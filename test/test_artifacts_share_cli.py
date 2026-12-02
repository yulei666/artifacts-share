from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import unittest
from unittest import mock
from urllib.parse import unquote, urlsplit
import zipfile


SCRIPT_PATH = Path(__file__).resolve().parents[1] / 'skills' / 'artifacts-share' / 'scripts' / 'artifacts_share.py'
SPEC = importlib.util.spec_from_file_location('artifacts_share', SCRIPT_PATH)
artifacts_share = importlib.util.module_from_spec(SPEC)
assert SPEC is not None and SPEC.loader is not None
SPEC.loader.exec_module(artifacts_share)

TEST_TOKEN = 'test-secret-bearer-token-987654321'


class MockShareServer:
  def __init__(
    self,
    *,
    put_barrier=None,
    fail_paths=None,
    hold_paths=None,
    on_put_start=None,
    on_put_end=None,
  ):
    self.put_barrier = put_barrier
    self.fail_paths = dict(fail_paths or {})
    self.hold_paths = dict(hold_paths or {})
    self.on_put_start = on_put_start
    self.on_put_end = on_put_end

    self.lock = threading.Lock()
    self.sessions = {}
    self.uploaded_files = {}
    self.content_lengths = {}
    self.put_paths = []
    self.events = []
    self.in_flight_puts = 0
    self.max_in_flight_puts = 0
    self.in_flight_at_commit = None
    self.in_flight_at_delete = None
    self.commit_count = 0
    self.delete_count = 0
    self.request_count = 0
    self.auth_errors = []
    self.barrier_broken = False
    self.delete_event = threading.Event()
    self._upload_seq = 0
    self._server = None
    self._thread = None

  @property
  def origin(self):
    host, port = self._server.server_address
    return f'http://{host}:{port}'

  def __enter__(self):
    outer = self

    class Handler(BaseHTTPRequestHandler):
      protocol_version = 'HTTP/1.1'

      def log_message(self, format, *args):
        return

      def _check_auth(self):
        auth = self.headers.get('Authorization')
        if auth != f'Bearer {TEST_TOKEN}':
          with outer.lock:
            outer.auth_errors.append(auth)
          self._send_json(401, {'error': {'code': 'unauthorized', 'message': 'Invalid token'}})
          return False
        return True

      def _send_json(self, status, payload):
        body = json.dumps(payload).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)

      def _send_empty(self, status):
        self.send_response(status)
        self.send_header('Content-Length', '0')
        self.send_header('Connection', 'close')
        self.end_headers()

      def do_POST(self):
        with outer.lock:
          outer.request_count += 1
        if not self._check_auth():
          return
        parsed = urlsplit(self.path)
        length = int(self.headers.get('Content-Length', '0'))
        raw = self.rfile.read(length) if length else b''

        if parsed.path == '/api/v1/uploads':
          payload = json.loads(raw.decode('utf-8'))
          with outer.lock:
            outer._upload_seq += 1
            upload_id = f'up-{outer._upload_seq}'
            artifact_id = payload.get('artifact_id') or '11111111-2222-4333-8444-555555555555'
            outer.sessions[upload_id] = {
              'upload_id': upload_id,
              'artifact_id': artifact_id,
              'version': outer._upload_seq,
              'meta': payload,
              'files': list(payload.get('files', [])),
            }
            outer.events.append(('begin', upload_id))
          self._send_json(201, {
            'upload_id': upload_id,
            'artifact_id': artifact_id,
            'version': outer._upload_seq,
            'expires_at': 9999999999,
          })
          return

        if parsed.path.startswith('/api/v1/uploads/') and parsed.path.endswith('/commit'):
          upload_id = unquote(parsed.path[len('/api/v1/uploads/'):-len('/commit')])
          with outer.lock:
            outer.commit_count += 1
            outer.in_flight_at_commit = outer.in_flight_puts
            outer.events.append(('commit', upload_id))
            session = outer.sessions.get(upload_id)
            if outer.in_flight_puts > 0:
              self._send_json(409, {'error': {'code': 'upload_busy', 'message': 'File writes are still in progress'}})
              return
          if not session:
            self._send_json(404, {'error': {'code': 'upload_not_found', 'message': 'Upload not found'}})
            return
          self._send_json(201, {
            'id': session['artifact_id'],
            'public_id': session['artifact_id'],
            'title': session['meta'].get('title', ''),
            'visibility': session['meta'].get('visibility', 'private'),
            'entry': session['meta'].get('entry', 'index.html'),
            'current_version': session['version'],
            'url': f'{outer.origin}/s/{session["artifact_id"]}',
            'password': 'secret-access-code' if session['meta'].get('visibility') == 'password' else None,
          })
          return

        self._send_json(404, {'error': {'code': 'not_found', 'message': 'Unknown POST endpoint'}})

      def do_PUT(self):
        with outer.lock:
          outer.request_count += 1
        if not self._check_auth():
          return
        parsed = urlsplit(self.path)
        prefix = '/api/v1/uploads/'
        marker = '/files/'
        if not parsed.path.startswith(prefix) or marker not in parsed.path:
          self._send_json(404, {'error': {'code': 'not_found', 'message': 'Unknown PUT endpoint'}})
          return
        rest = parsed.path[len(prefix):]
        upload_id, encoded_rel = rest.split(marker, 1)
        rel_path = '/'.join(unquote(part) for part in encoded_rel.split('/'))

        cl_header = self.headers.get('Content-Length')
        length = int(cl_header) if cl_header is not None else 0

        with outer.lock:
          outer.in_flight_puts += 1
          if outer.in_flight_puts > outer.max_in_flight_puts:
            outer.max_in_flight_puts = outer.in_flight_puts
          outer.put_paths.append(rel_path)
          outer.events.append(('put_start', rel_path))

        try:
          if outer.on_put_start is not None:
            outer.on_put_start(rel_path)

          body = self.rfile.read(length) if length else b''

          if outer.put_barrier is not None:
            try:
              outer.put_barrier.wait()
            except threading.BrokenBarrierError:
              with outer.lock:
                outer.barrier_broken = True

          hold = outer.hold_paths.get(rel_path)
          if hold is not None:
            started_event, release_event = hold
            started_event.set()
            release_event.wait(timeout=5)

          failure = outer.fail_paths.get(rel_path)
          if failure is not None:
            status, code, message = failure
            self._send_json(status, {'error': {'code': code, 'message': message}})
            return

          with outer.lock:
            outer.uploaded_files[rel_path] = body
            outer.content_lengths[rel_path] = cl_header
          self._send_json(200, {'path': rel_path, 'size': len(body)})
        finally:
          with outer.lock:
            outer.in_flight_puts -= 1
            outer.events.append(('put_end', rel_path))
          if outer.on_put_end is not None:
            outer.on_put_end(rel_path)

      def do_DELETE(self):
        with outer.lock:
          outer.request_count += 1
        if not self._check_auth():
          return
        parsed = urlsplit(self.path)
        prefix = '/api/v1/uploads/'
        if not parsed.path.startswith(prefix):
          self._send_json(404, {'error': {'code': 'not_found', 'message': 'Unknown DELETE endpoint'}})
          return
        upload_id = unquote(parsed.path[len(prefix):])
        with outer.lock:
          outer.delete_count += 1
          outer.in_flight_at_delete = outer.in_flight_puts
          outer.events.append(('delete', upload_id))
          outer.sessions.pop(upload_id, None)
        outer.delete_event.set()
        self._send_empty(204)

    self._server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    self._thread = threading.Thread(target=self._server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
    self._thread.start()
    return self

  def __exit__(self, exc_type, exc, tb):
    self._server.shutdown()
    self._server.server_close()
    self._thread.join(timeout=5)


class ArtifactsShareCliTests(unittest.TestCase):
  def _env(self, origin):
    return mock.patch.dict(
      os.environ,
      {
        'ARTIFACTS_SHARE_URL': origin,
        'ARTIFACTS_SHARE_TOKEN': TEST_TOKEN,
      },
      clear=False,
    )

  def _make_sample_dir(self, root: Path, count=12):
    expected = {}
    for idx in range(count):
      if idx == 0:
        rel = 'index.html'
        content = b'<!doctype html><html><body>Hello concurrent world</body></html>'
      elif idx == 1:
        rel = 'empty.txt'
        content = b''
      elif idx == 2:
        rel = 'docs/\u4e2d\u6587 \u62a5\u544a.txt'
        content = ('UTF-8 report content \u2713 ' * 200).encode('utf-8')
      else:
        rel = f'assets/sub-{idx % 3}/file-{idx:02d}.bin'
        content = bytes((idx * 31 + b) % 256 for b in range(4096 + idx * 137))
      target = root / rel
      target.parent.mkdir(parents=True, exist_ok=True)
      target.write_bytes(content)
      expected[rel] = content

    # Add OS junk that must be ignored.
    (root / '.DS_Store').write_bytes(b'mac-junk')
    junk_dir = root / '__MACOSX'
    junk_dir.mkdir(exist_ok=True)
    (junk_dir / 'index.html').write_bytes(b'ignored')
    return expected

  def _make_sample_zip(self, zip_path: Path, count=24):
    expected = {}
    with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
      for idx in range(count):
        if idx == 0:
          rel = 'index.html'
          content = b'<!doctype html><h1>ZIP Concurrent</h1>'
        elif idx == 1:
          rel = 'empty.txt'
          content = b''
        elif idx == 2:
          rel = 'notes/\u65e5\u672c\u8a9e file.md'
          content = ('# Title\n' + '\u30c6\u30b9\u30c8' * 1500).encode('utf-8')
        else:
          rel = f'chunks/dir-{idx % 4}/part-{idx:02d}.dat'
          # Pseudo-random incompressible-ish bytes mixed with repeated slices to stress zlib + seeks.
          content = bytes(((idx * 73 + i * 19 + (i // 17)) % 256) for i in range(32768 + idx * 521))
        archive.writestr(f'site/{rel}', content)
        expected[rel] = content
      archive.writestr('site/.DS_Store', b'junk')
      archive.writestr('site/__MACOSX/._index.html', b'junk')
    return expected

  def test_directory_concurrent_upload_proves_concurrency_and_exact_bytes(self):
    with tempfile.TemporaryDirectory() as tmp:
      src = Path(tmp) / 'site'
      src.mkdir()
      expected = self._make_sample_dir(src, count=12)

      barrier = threading.Barrier(4, timeout=5)
      with MockShareServer(put_barrier=barrier) as server:
        with self._env(server.origin):
          args = artifacts_share.configure(['publish', str(src), '--concurrency', '4'])
          result = artifacts_share.execute(args)

        self.assertEqual(server.auth_errors, [])
        self.assertFalse(server.barrier_broken)
        self.assertGreaterEqual(server.max_in_flight_puts, 4)
        self.assertEqual(server.commit_count, 1)
        self.assertEqual(server.delete_count, 0)
        self.assertEqual(server.in_flight_at_commit, 0)
        self.assertEqual(set(server.uploaded_files.keys()), set(expected.keys()))
        for rel, body in expected.items():
          self.assertEqual(server.uploaded_files[rel], body)
          self.assertEqual(server.content_lengths[rel], str(len(body)))

        # Every put_end must happen strictly before commit.
        commit_idx = next(i for i, (ev, _) in enumerate(server.events) if ev == 'commit')
        put_end_indices = [i for i, (ev, _) in enumerate(server.events) if ev == 'put_end']
        self.assertEqual(len(put_end_indices), len(expected))
        self.assertTrue(all(idx < commit_idx for idx in put_end_indices))
        self.assertEqual(result['current_version'], 1)

  def test_zip_concurrent_upload_integrity_and_handle_cleanup(self):
    with tempfile.TemporaryDirectory() as tmp:
      zip_path = Path(tmp) / 'bundle.zip'
      expected = self._make_sample_zip(zip_path, count=24)

      tracked_archives = []
      track_lock = threading.Lock()
      real_zipfile = artifacts_share.ZipFile

      class TrackingZipFile(real_zipfile):
        def __init__(self, *args, **kwargs):
          super().__init__(*args, **kwargs)
          with track_lock:
            tracked_archives.append(self)

      barrier = threading.Barrier(6, timeout=5)
      with MockShareServer(put_barrier=barrier) as server:
        with self._env(server.origin), mock.patch.object(artifacts_share, 'ZipFile', TrackingZipFile):
          args = artifacts_share.configure([
            'publish',
            str(zip_path),
            '--entry',
            'site/index.html',
            '--concurrency',
            '6',
          ])
          result = artifacts_share.execute(args)

        self.assertEqual(server.auth_errors, [])
        self.assertFalse(server.barrier_broken)
        self.assertGreaterEqual(server.max_in_flight_puts, 6)
        self.assertEqual(server.commit_count, 1)
        self.assertEqual(server.delete_count, 0)
        self.assertEqual(server.in_flight_at_commit, 0)
        self.assertEqual(result['entry'], 'index.html')
        self.assertEqual(set(server.uploaded_files.keys()), set(expected.keys()))
        for rel, body in expected.items():
          self.assertEqual(server.uploaded_files[rel], body, f'Corrupted bytes for ZIP entry {rel}')
          self.assertEqual(server.content_lengths[rel], str(len(body)))

        # 1 initial scan handle + 6 per-thread handles (reused across all 24 entries), all closed.
        self.assertEqual(len(tracked_archives), 7)
        self.assertTrue(all(archive.fp is None for archive in tracked_archives))

  def test_zip_rejects_encrypted_and_non_regular_entries_and_closes_handle(self):
    with tempfile.TemporaryDirectory() as tmp:
      symlink_zip = Path(tmp) / 'symlink.zip'
      with zipfile.ZipFile(symlink_zip, 'w') as archive:
        info = zipfile.ZipInfo('link.html')
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(info, 'target.html')

      encrypted_zip = Path(tmp) / 'encrypted.zip'
      with zipfile.ZipFile(encrypted_zip, 'w') as archive:
        archive.writestr('secret.html', b'data')
      raw = bytearray(encrypted_zip.read_bytes())
      # Flip the encrypted bit (bit 0) in the central directory general purpose bit flag.
      cd_offset = raw.index(b'PK\x01\x02')
      raw[cd_offset + 8] |= 0x1
      encrypted_zip.write_bytes(bytes(raw))

      tracked = []
      real_zipfile = artifacts_share.ZipFile

      class TrackingZipFile(real_zipfile):
        def __init__(self, *args, **kwargs):
          super().__init__(*args, **kwargs)
          tracked.append(self)

      with mock.patch.object(artifacts_share, 'ZipFile', TrackingZipFile):
        for bad_zip in (symlink_zip, encrypted_zip):
          with self.assertRaises(artifacts_share.ShareError):
            with artifacts_share.upload_files(bad_zip):
              pass
      self.assertEqual(len(tracked), 2)
      self.assertTrue(all(archive.fp is None for archive in tracked))

  def test_failure_mid_upload_cancels_queued_and_waits_before_delete(self):
    with tempfile.TemporaryDirectory() as tmp:
      src = Path(tmp) / 'site'
      src.mkdir()
      for idx in range(12):
        (src / f'f{idx:02d}.txt').write_bytes(f'file-{idx}'.encode('utf-8'))

      f01_started = threading.Event()
      f02_started = threading.Event()
      release_in_flight = threading.Event()
      f00_returned = threading.Event()

      def on_put_start(rel_path):
        if rel_path == 'f00.txt':
          f01_started.wait(timeout=5)
          f02_started.wait(timeout=5)

      def on_put_end(rel_path):
        if rel_path == 'f00.txt':
          f00_returned.set()

      with MockShareServer(
        fail_paths={'f00.txt': (500, 'internal_error', 'Simulated failure')},
        hold_paths={
          'f01.txt': (f01_started, release_in_flight),
          'f02.txt': (f02_started, release_in_flight),
        },
        on_put_start=on_put_start,
        on_put_end=on_put_end,
      ) as server:
        delete_arrived_early = []

        def release_after_check():
          if f00_returned.wait(timeout=5):
            # Confirm DELETE does not fire while f01.txt and f02.txt are still in-flight.
            delete_arrived_early.append(server.delete_event.wait(timeout=0.05))
          release_in_flight.set()

        helper = threading.Thread(target=release_after_check, daemon=True)
        helper.start()

        with self._env(server.origin):
          args = artifacts_share.configure(['publish', str(src), '--concurrency', '3'])
          with self.assertRaises(artifacts_share.ShareError) as ctx:
            artifacts_share.execute(args)

        helper.join(timeout=5)

        self.assertIn('HTTP 500', str(ctx.exception))
        self.assertNotIn(TEST_TOKEN, str(ctx.exception))
        self.assertEqual(delete_arrived_early, [False])
        self.assertEqual(server.commit_count, 0)
        self.assertEqual(server.delete_count, 1)
        self.assertEqual(server.in_flight_at_delete, 0)
        self.assertEqual(len(server.put_paths), 3)

        delete_idx = next(i for i, (ev, _) in enumerate(server.events) if ev == 'delete')
        put_end_indices = [i for i, (ev, _) in enumerate(server.events) if ev == 'put_end']
        self.assertEqual(len(put_end_indices), 3)
        self.assertTrue(all(idx < delete_idx for idx in put_end_indices))

  def test_failure_mid_zip_upload_413_waits_for_in_flight_before_delete_and_zip_close(self):
    with tempfile.TemporaryDirectory() as tmp:
      zip_path = Path(tmp) / 'bundle.zip'
      with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for idx in range(10):
          archive.writestr(f'app/f{idx:02d}.bin', bytes((idx + i) % 256 for i in range(16384)))

      tracked_archives = []
      track_lock = threading.Lock()
      real_zipfile = artifacts_share.ZipFile

      class TrackingZipFile(real_zipfile):
        def __init__(self, *args, **kwargs):
          super().__init__(*args, **kwargs)
          with track_lock:
            tracked_archives.append(self)

      f01_started = threading.Event()
      f02_started = threading.Event()
      release_in_flight = threading.Event()
      f00_returned = threading.Event()

      def on_put_start(rel_path):
        if rel_path == 'f00.bin':
          f01_started.wait(timeout=5)
          f02_started.wait(timeout=5)

      def on_put_end(rel_path):
        if rel_path == 'f00.bin':
          f00_returned.set()

      with MockShareServer(
        fail_paths={'f00.bin': (413, 'file_too_large', 'Too large')},
        hold_paths={
          'f01.bin': (f01_started, release_in_flight),
          'f02.bin': (f02_started, release_in_flight),
        },
        on_put_start=on_put_start,
        on_put_end=on_put_end,
      ) as server:
        delete_arrived_early = []

        def release_after_check():
          if f00_returned.wait(timeout=5):
            delete_arrived_early.append(server.delete_event.wait(timeout=0.05))
          release_in_flight.set()

        helper = threading.Thread(target=release_after_check, daemon=True)
        helper.start()

        with self._env(server.origin), mock.patch.object(artifacts_share, 'ZipFile', TrackingZipFile):
          args = artifacts_share.configure(['publish', str(zip_path), '--concurrency', '3'])
          with self.assertRaises(artifacts_share.ShareError) as ctx:
            artifacts_share.execute(args)

        helper.join(timeout=5)

        self.assertIn('HTTP 413', str(ctx.exception))
        self.assertEqual(delete_arrived_early, [False])
        self.assertEqual(server.commit_count, 0)
        self.assertEqual(server.delete_count, 1)
        self.assertEqual(server.in_flight_at_delete, 0)
        self.assertEqual(len(server.put_paths), 3)
        self.assertTrue(all(archive.fp is None for archive in tracked_archives))

  def test_keyboard_interrupt_cancels_waits_aborts_and_closes_zip(self):
    with tempfile.TemporaryDirectory() as tmp:
      zip_path = Path(tmp) / 'interrupt.zip'
      with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for idx in range(10):
          archive.writestr(f'f{idx:02d}.txt', f'payload-{idx}'.encode('utf-8') * 500)

      tracked_archives = []
      track_lock = threading.Lock()
      real_zipfile = artifacts_share.ZipFile

      class TrackingZipFile(real_zipfile):
        def __init__(self, *args, **kwargs):
          super().__init__(*args, **kwargs)
          with track_lock:
            tracked_archives.append(self)

      f00_started = threading.Event()
      f01_started = threading.Event()
      release_in_flight = threading.Event()

      def interrupt_on_wait(fs, return_when=None):
        f00_started.wait(timeout=5)
        f01_started.wait(timeout=5)
        threading.Timer(0.05, release_in_flight.set).start()
        raise KeyboardInterrupt()

      with MockShareServer(
        hold_paths={
          'f00.txt': (f00_started, release_in_flight),
          'f01.txt': (f01_started, release_in_flight),
        },
      ) as server:
        with self._env(server.origin), \
          mock.patch.object(artifacts_share, 'ZipFile', TrackingZipFile), \
          mock.patch.object(artifacts_share, 'wait', side_effect=interrupt_on_wait):
          args = artifacts_share.configure(['publish', str(zip_path), '--concurrency', '2'])
          with self.assertRaises(KeyboardInterrupt):
            artifacts_share.execute(args)

        self.assertEqual(server.commit_count, 0)
        self.assertEqual(server.delete_count, 1)
        self.assertEqual(server.in_flight_at_delete, 0)
        self.assertEqual(len(server.put_paths), 2)
        delete_idx = next(i for i, (ev, _) in enumerate(server.events) if ev == 'delete')
        put_end_indices = [i for i, (ev, _) in enumerate(server.events) if ev == 'put_end']
        self.assertEqual(len(put_end_indices), 2)
        self.assertTrue(all(idx < delete_idx for idx in put_end_indices))
        self.assertTrue(all(archive.fp is None for archive in tracked_archives))

  def test_concurrency_one_sequential_fast_path_skips_thread_pool(self):
    with tempfile.TemporaryDirectory() as tmp:
      src = Path(tmp) / 'site'
      src.mkdir()
      expected = self._make_sample_dir(src, count=4)

      with MockShareServer() as server:
        with self._env(server.origin), \
          mock.patch.object(artifacts_share, 'ThreadPoolExecutor', side_effect=AssertionError('should not spawn pool')):
          args = artifacts_share.configure(['publish', str(src), '--concurrency', '1'])
          artifacts_share.execute(args)

        self.assertEqual(server.max_in_flight_puts, 1)
        self.assertEqual(server.commit_count, 1)
        self.assertEqual(server.uploaded_files, expected)

  def test_single_file_fast_path_skips_thread_pool(self):
    with tempfile.TemporaryDirectory() as tmp:
      html = Path(tmp) / 'index.html'
      html.write_bytes(b'<h1>Single file</h1>')

      with MockShareServer() as server:
        with self._env(server.origin), \
          mock.patch.object(artifacts_share, 'ThreadPoolExecutor', side_effect=AssertionError('should not spawn pool')):
          args = artifacts_share.configure(['publish', str(html)])
          self.assertEqual(args.concurrency, artifacts_share.DEFAULT_CONCURRENCY)
          artifacts_share.execute(args)

        self.assertEqual(server.max_in_flight_puts, 1)
        self.assertEqual(server.commit_count, 1)
        self.assertEqual(server.uploaded_files, {'index.html': b'<h1>Single file</h1>'})

  def test_dry_run_untouched_with_concurrency(self):
    with tempfile.TemporaryDirectory() as tmp:
      zip_path = Path(tmp) / 'dry.zip'
      self._make_sample_zip(zip_path, count=5)

      with MockShareServer() as server:
        with self._env(server.origin):
          args = artifacts_share.configure(['publish', str(zip_path), '--dry-run', '--concurrency', '8'])
          result = artifacts_share.execute(args)

        self.assertEqual(server.request_count, 0)
        self.assertEqual(result['file_count'], 5)
        self.assertEqual(result['source_kind'], 'folder')
        self.assertIn('index.html', result['files'])

  def test_invalid_concurrency_rejected(self):
    for bad in ('0', '-1', '17', 'abc'):
      stderr = io.StringIO()
      with mock.patch.object(sys, 'stderr', stderr):
        with self.assertRaises(SystemExit) as ctx:
          artifacts_share.configure(['publish', 'index.html', '--concurrency', bad])
      self.assertEqual(ctx.exception.code, 2)

    with tempfile.TemporaryDirectory() as tmp:
      html = Path(tmp) / 'index.html'
      html.write_bytes(b'<h1>Hi</h1>')
      for bad_value in (0, -1, 17, True):
        args = artifacts_share.configure(['publish', str(html)])
        args.concurrency = bad_value
        with self.assertRaises(artifacts_share.ShareError):
          artifacts_share.publish(args)

  def test_bearer_token_not_leaked_in_network_errors(self):
    with tempfile.TemporaryDirectory() as tmp:
      html = Path(tmp) / 'index.html'
      html.write_bytes(b'<h1>Hi</h1>')
      # Reserve then close a local port to get a fast deterministic connection-refused error.
      with MockShareServer() as server:
        dead_origin = server.origin
      with self._env(dead_origin):
        args = artifacts_share.configure(['publish', str(html)])
        with self.assertRaises(artifacts_share.ShareError) as ctx:
          artifacts_share.execute(args)
      self.assertNotIn(TEST_TOKEN, str(ctx.exception))

  def test_boolean_metadata_options_with_and_without_boolean_optional_action(self):
    def check_cases():
      for cmd in (['publish', 'index.html'], ['patch', '11111111-2222-4333-8444-555555555555']):
        omitted = artifacts_share.configure(cmd)
        self.assertIsNone(omitted.spa_fallback)
        self.assertIsNone(omitted.indexable)
        self.assertEqual(artifacts_share.metadata(omitted), {})

        enabled = artifacts_share.configure(cmd + ['--spa-fallback', '--indexable'])
        self.assertIs(enabled.spa_fallback, True)
        self.assertIs(enabled.indexable, True)

        disabled = artifacts_share.configure(cmd + ['--no-spa-fallback', '--no-indexable'])
        self.assertIs(disabled.spa_fallback, False)
        self.assertIs(disabled.indexable, False)

        last_false = artifacts_share.configure(cmd + ['--spa-fallback', '--no-spa-fallback'])
        self.assertIs(last_false.spa_fallback, False)

        last_true = artifacts_share.configure(cmd + ['--no-indexable', '--indexable'])
        self.assertIs(last_true.indexable, True)

    check_cases()
    if hasattr(artifacts_share.argparse, 'BooleanOptionalAction'):
      saved = artifacts_share.argparse.BooleanOptionalAction
      delattr(artifacts_share.argparse, 'BooleanOptionalAction')
      try:
        check_cases()
      finally:
        artifacts_share.argparse.BooleanOptionalAction = saved


if __name__ == '__main__':
  unittest.main()

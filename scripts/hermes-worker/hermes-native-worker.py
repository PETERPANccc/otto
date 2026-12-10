"""Candidate v2 native-profile bridge. Import is stdlib-only and performs no IO.

NOT a sandbox or ask-all gate: an approved native turn may use the profile's
persona, memory, model/fallback route, existing allowlisted hooks and permissions.
accept_hooks=False only withholds NEW hook consent. No live execution is a test.
Turn is always two-phase: SESSION_READY_AWAITING_SUBMIT, then the private stdin
{v:2,op:'submit',runId} commit. No commit means no prompt.submit, never auto-retry.
"""
import asyncio
import contextlib
import hashlib
import io
import json
import logging
import math
import os
from pathlib import Path
import re
import secrets
import stat
import sys
import threading
import time

HOME = ''
SOURCE = ''
# Mirror only the Host-trusted registry's runtime fields; no caller-defined home/source.
TARGETS = {}
# OTTO push: the profile to drive is supplied by the paired Hermes itself, never by a browser.
_otto_home = os.environ.get('OTTO_HERMES_HOME')
_otto_source = os.environ.get('OTTO_HERMES_SOURCE')
_otto_python = os.environ.get('OTTO_HERMES_PYTHON')
if _otto_home and _otto_source and _otto_python and os.path.isabs(_otto_home) and os.path.isabs(_otto_source) and os.path.isabs(_otto_python):
    TARGETS['otto'] = {'profileId': _otto_home, 'sourceDirectory': _otto_source, 'pythonExecutable': _otto_python,
                       'normalPolicy': 'inherited-tools-without-text-only-field', 'resumeOmitMessages': True,
                       'openRequestsSnapshot': True, 'auditedCodeSha': None}

SRQ_FENCE = '__srq_unknown__'
HEX = re.compile(r'[a-f0-9]{64}\Z')
UUID = r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
TURN = re.compile('nt-' + UUID + r'\Z')
RUN = re.compile('nr-' + UUID + r'\Z')
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}\Z')
TERMINAL = frozenset({'succeeded', 'failed', 'stopped'})
STATES = TERMINAL | {'prepared', 'dispatching', 'running', 'stop_requested', 'unknown'}
BASE = frozenset({'v', 'op', 'targetId', 'sessionKey', 'turnId', 'runId', 'anchorHash',
                  'bindingHash', 'inputSha256', 'expected', 'nativeSessionId'})
CONSENT = frozenset({'originalContext', 'originalAutomation', 'originalModelRouting', 'originalPermissions'})
IDENTITY = ('targetId', 'sessionKey', 'turnId', 'runId', 'anchorHash', 'bindingHash', 'inputSha256', 'expected')
FLAGS = ('submitAttempted', 'admitted', 'started', 'usageObserved', 'stopRequested')
CORE = ('state', 'nativeSessionId', 'admissionId', 'generation', 'resultText', 'usage',
        'submitAttempted', 'admitted', 'started', 'usageObserved')
USAGE = frozenset({'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'api_calls'})
STATUS_KEYS = frozenset(('v', 'type', *IDENTITY, 'revision', *CORE, 'stopRequested', 'updatedAt',
                         'pendingRequests', 'activity', 'toolEvents', 'code'))
MAX_FRAME = 65536
MAX_RECORD = 262144


class Refusal(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def require(value, code):
    if not value:
        raise Refusal(code)


def digest(value):
    if not isinstance(value, bytes):
        value = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    return hashlib.sha256(value).hexdigest()


def identifier(value):
    return type(value) is str and ID.fullmatch(value) is not None


def target_spec(target_id):
    require(type(target_id) is str and target_id in TARGETS, 'INVALID_TARGET')
    return TARGETS[target_id]


def expected(value):
    return (type(value) is dict and set(value) == {'instanceId', 'authorityEpoch'}
            and identifier(value['instanceId']) and type(value['authorityEpoch']) is int and value['authorityEpoch'] > 0)


def parse_json(raw, limit=MAX_FRAME):
    require(type(raw) is bytes and 0 < len(raw) <= limit, 'INVALID_FRAME')
    def pairs(items):
        out = {}
        for key, value in items:
            require(key not in out, 'DUPLICATE_JSON_KEY')
            out[key] = value
        return out
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=pairs,
                          parse_constant=lambda _: (_ for _ in ()).throw(Refusal('INVALID_FRAME')))
    except Refusal:
        raise
    except (ValueError, UnicodeError, RecursionError):
        raise Refusal('INVALID_FRAME') from None


def bounded_text(value, size):
    require(type(value) is str and '\x00' not in value, 'INVALID_TEXT')
    try:
        require(len(value.encode('utf-8')) <= size, 'TEXT_LIMIT')
    except UnicodeError:
        raise Refusal('INVALID_TEXT') from None
    return value


def validate_request(value):
    require(type(value) is dict and type(value.get('v')) is int and value['v'] == 2
            and type(value.get('targetId')) is str and value['targetId'] in TARGETS, 'INVALID_REQUEST')
    op = value.get('op')
    require(type(op) is str and op in {'inspect', 'turn', 'observe', 'recover', 'stop', 'respond'}, 'INVALID_REQUEST')
    if op == 'inspect':
        require(set(value) == {'v', 'op', 'targetId'}, 'UNKNOWN_REQUEST_FIELD')
        return dict(value)
    more = {'turn': {'text', 'consent', 'limits'}, 'stop': {'scope'},
            'respond': {'requestId', 'requestHash', 'response'}}.get(op, set())
    require(set(value) == BASE | more, 'UNKNOWN_REQUEST_FIELD')
    require(all(type(value[k]) is str and HEX.fullmatch(value[k]) for k in
                ('sessionKey', 'anchorHash', 'bindingHash', 'inputSha256')), 'INVALID_BINDING')
    require(type(value['turnId']) is str and TURN.fullmatch(value['turnId'])
            and type(value['runId']) is str and RUN.fullmatch(value['runId'])
            and expected(value['expected']), 'INVALID_IDENTITY')
    require(value['nativeSessionId'] is None or identifier(value['nativeSessionId']), 'INVALID_SESSION_ID')
    if op == 'turn':
        text = bounded_text(value['text'], 8192)
        require(bool(text.strip()) and digest(text.encode('utf-8')) == value['inputSha256'], 'INPUT_HASH_MISMATCH')
        require(type(value['consent']) is dict and set(value['consent']) == CONSENT
                and all(v is True for v in value['consent'].values()), 'NATIVE_CONSENT_REQUIRED')
        limits = value['limits']
        require(type(limits) is dict and set(limits) == {'maxIterations', 'runBudget'}
                and type(limits['maxIterations']) is int and 1 <= limits['maxIterations'] <= 50
                and type(limits['runBudget']) is int and 30 <= limits['runBudget'] <= 600, 'INVALID_LIMITS')
    if op == 'stop':
        require(value['scope'] in ('turn', 'session'), 'INVALID_STOP_SCOPE')
    if op == 'respond':
        require(identifier(value['requestId']) and type(value['requestHash']) is str
                and HEX.fullmatch(value['requestHash']), 'INVALID_RESPONSE')
        response = value['response']
        require(type(response) is dict and {'optionId'} <= set(response) <= {'optionId', 'text'}
                and identifier(response['optionId']), 'INVALID_RESPONSE')
        if 'text' in response:
            bounded_text(response['text'], 4096)
    return dict(value)


def scrub(value, size):
    value = value if type(value) is str else ''
    value = re.sub(r'(?i)\bBearer\s+\S+', 'Bearer [REDACTED]', value)
    value = re.sub(r'(?i)\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+', r'\1=[REDACTED]', value)
    value = re.sub(r'\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{12,}', '[REDACTED]', value)
    value = ''.join(c for c in value if c in '\n\t' or ord(c) >= 32)
    return value.encode('utf-8', errors='replace')[:size].decode('utf-8', errors='ignore')


def usage_view(value):
    return {k: v for k, v in value.items() if k in USAGE and type(v) in (int, float)
            and math.isfinite(v) and 0 <= v <= 10**15} if type(value) is dict else {}


def activity_unknown():
    return {'processes': None, 'delegations': None, 'verified': False}


def validate_status(s):
    require(type(s) is dict and set(s) == STATUS_KEYS and s['v'] == 2 and s['type'] == 'status', 'JOURNAL_INVALID')
    require(s['state'] in STATES and type(s['revision']) is int and s['revision'] > 0
            and type(s['updatedAt']) is int and s['updatedAt'] >= 0, 'JOURNAL_INVALID')
    for key in FLAGS:
        require(type(s[key]) is bool, 'JOURNAL_INVALID')
    require(s['nativeSessionId'] is None or identifier(s['nativeSessionId']), 'JOURNAL_INVALID')
    require(s['admissionId'] is None or identifier(s['admissionId']), 'JOURNAL_INVALID')
    require(s['generation'] is None or type(s['generation']) is int and s['generation'] >= 0, 'JOURNAL_INVALID')
    require(s['resultText'] is None or type(s['resultText']) is str
            and len(s['resultText'].encode('utf-8')) <= 16384, 'JOURNAL_INVALID')
    require(usage_view(s['usage']) == s['usage'] and type(s['usage']) is dict, 'JOURNAL_INVALID')
    require(s['code'] is None or type(s['code']) is str and re.fullmatch(r'[A-Z][A-Z0-9_]{1,79}', s['code']), 'JOURNAL_INVALID')
    a = s['activity']
    require(type(a) is dict and set(a) == {'processes', 'delegations', 'verified'} and type(a['verified']) is bool
            and all(a[k] is None or type(a[k]) is int and 0 <= a[k] <= 100000 for k in ('processes', 'delegations')),
            'JOURNAL_INVALID')
    require(not a['verified'] or None not in (a['processes'], a['delegations']), 'JOURNAL_INVALID')
    require(type(s['pendingRequests']) is list and len(s['pendingRequests']) <= 8
            and type(s['toolEvents']) is list and len(s['toolEvents']) <= 12, 'JOURNAL_INVALID')
    for p in s['pendingRequests']:
        require(type(p) is dict and set(p) == {'requestId', 'requestHash', 'kind', 'title', 'prompt', 'options', 'allowsText'}
                and identifier(p['requestId']) and HEX.fullmatch(p['requestHash']) and p['kind'] in ('approval', 'clarify')
                and type(p['allowsText']) is bool and type(p['options']) is list and len(p['options']) <= 18,
                'JOURNAL_INVALID')
        bounded_text(p['title'], 160); bounded_text(p['prompt'], 4096)
        for opt in p['options']:
            require(type(opt) is dict and {'id', 'label'} <= set(opt) <= {'id', 'label', 'decision'}
                    and identifier(opt['id']) and ('decision' not in opt or opt['decision'] in ('once', 'deny')),
                    'JOURNAL_INVALID')
            bounded_text(opt['label'], 256)
    for event in s['toolEvents']:
        require(type(event) is dict and set(event) == {'name', 'status', 'summary'}
                and identifier(event['name']) and event['status'] in ('started', 'completed', 'failed'), 'JOURNAL_INVALID')
        bounded_text(event['summary'], 256)
    require(not s['admitted'] or (s['submitAttempted'] and s['nativeSessionId'] and s['admissionId']), 'JOURNAL_INVALID')


class Lock:
    def __init__(self, fd):
        self.fd, self.locked = fd, False

    def acquire(self, blocking=True):
        if os.name == 'nt':
            import msvcrt
            os.lseek(self.fd, 0, os.SEEK_SET)
            try:
                msvcrt.locking(self.fd, msvcrt.LK_LOCK if blocking else msvcrt.LK_NBLCK, 1)
            except OSError:
                return False
        else:
            import fcntl
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
            except BlockingIOError:
                return False
        self.locked = True
        return True

    def close(self):
        if self.fd is None:
            return
        try:
            if self.locked and os.name == 'nt':
                import msvcrt
                os.lseek(self.fd, 0, os.SEEK_SET); msvcrt.locking(self.fd, msvcrt.LK_UNLCK, 1)
            elif self.locked:
                import fcntl
                fcntl.flock(self.fd, fcntl.LOCK_UN)
        finally:
            os.close(self.fd); self.fd = None

    def __enter__(self):
        require(self.acquire(), 'JOURNAL_LOCKED'); return self

    def __exit__(self, *exc):
        self.close()


class Store:
    """Only this bridge's owned tree. Production home is fixed by main, never wire supplied.

    Session index reserves every turn BEFORE its file/create/submit. Missing rows or
    partial commits block future turns; no repair creates a replacement SID. Turn
    files are the sticky authority. Anchor index prevents changing sessionKey for
    the same anchor. Hash semantics themselves remain the trusted Host's duty.
    """
    def __init__(self, trusted_profile_home, clock=time.time, target_id='lin'):
        target_spec(target_id)
        self.home, self.clock, self.target_id = Path(trusted_profile_home), clock, target_id

    @contextlib.contextmanager
    def directory(self, parts=(), create=False):
        require(self.home.is_absolute() and all(type(p) is str and re.fullmatch(r'[a-zA-Z0-9_.-]+', p)
                                               and p not in ('.', '..') for p in parts), 'UNSAFE_DIRECTORY')
        if os.name == 'posix':
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            fd = os.open(self.home.anchor, flags)
            try:
                for part in self.home.parts[1:]:
                    child = os.open(part, flags, dir_fd=fd); os.close(fd); fd = child
                info = os.fstat(fd)
                require(info.st_uid == os.geteuid() and not info.st_mode & 0o022, 'UNSAFE_HOME')
                for part in ('otto-native', *parts):
                    if create:
                        try:
                            os.mkdir(part, 0o700, dir_fd=fd); os.fsync(fd)
                        except FileExistsError:
                            pass
                    child = os.open(part, flags, dir_fd=fd)
                    info = os.fstat(child)
                    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                        os.close(child); raise Refusal('UNSAFE_DIRECTORY')
                    os.close(fd); fd = child
                yield fd
            finally:
                os.close(fd)
        else:  # offline Windows tests only, never the live Linux route
            current = self.home
            require(current.is_dir() and not current.is_symlink(), 'UNSAFE_HOME')
            for part in ('otto-native', *parts):
                current /= part
                if create:
                    try: current.mkdir(mode=0o700)
                    except FileExistsError: pass
                require(current.is_dir() and not current.is_symlink(), 'UNSAFE_DIRECTORY')
            yield current

    def open(self, directory, name, flags):
        require(re.fullmatch(r'[a-zA-Z0-9_.-]+', name) is not None, 'UNSAFE_FILE')
        flags |= getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0)
        if os.name == 'nt':
            require(not (directory / name).is_symlink(), 'UNSAFE_FILE')
            fd = os.open(directory / name, flags, 0o600)
        else:
            fd = os.open(name, flags, 0o600, dir_fd=directory)
        try:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'UNSAFE_FILE')
            if os.name == 'posix':
                require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600, 'UNSAFE_FILE')
            return fd
        except BaseException:
            os.close(fd); raise

    def _read(self, name):
        with self.directory(('journal',)) as directory:
            fd = self.open(directory, name + '.json', os.O_RDONLY)
            try:
                raw = bytearray()
                while True:
                    chunk = os.read(fd, 65536)
                    raw.extend(chunk); require(len(raw) <= MAX_RECORD, 'JOURNAL_LIMIT')
                    if not chunk: break
                return parse_json(bytes(raw), MAX_RECORD)
            finally:
                os.close(fd)

    def _write(self, name, value):
        raw = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
        require(len(raw) <= MAX_RECORD, 'JOURNAL_LIMIT')
        with self.directory(('journal',)) as directory:
            try: fd = self.open(directory, name + '.json', os.O_RDONLY)
            except FileNotFoundError: pass
            else: os.close(fd)
            temp = name + '.' + secrets.token_hex(8) + '.tmp'
            fd = self.open(directory, temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
            try:
                rest = memoryview(raw)
                while rest:
                    n = os.write(fd, rest); require(n > 0, 'JOURNAL_WRITE_FAILED'); rest = rest[n:]
                os.fsync(fd)
            finally:
                os.close(fd)
            if os.name == 'nt':
                os.replace(directory / temp, directory / (name + '.json'))
            else:
                os.replace(temp, name + '.json', src_dir_fd=directory, dst_dir_fd=directory); os.fsync(directory)

    def locked(self, create=False):
        with self.directory(('journal',), create=create) as directory:
            return Lock(self.open(directory, 'journal.lock', os.O_RDWR | (os.O_CREAT if create else 0)))

    def claim(self, name, create=False):
        with self.directory(('journal',), create=create) as directory:
            lock = Lock(self.open(directory, name + '.claim', os.O_RDWR | (os.O_CREAT if create else 0)))
        if not lock.acquire(False):
            lock.close(); raise Refusal('ALREADY_ACTIVE')
        return lock

    def live(self, run_id):
        try:
            lock = self.claim(run_id)
        except Refusal as error:
            if error.code == 'ALREADY_ACTIVE': return True
            raise
        except FileNotFoundError:
            return False
        lock.close(); return False

    @contextlib.asynccontextmanager
    async def control(self, req):
        # Serialize coarse session controls against starting the next turn. The
        # canonical process.stop has no generation CAS, so a pre-await check alone
        # cannot safely stop an old turn after a follow-up has been admitted.
        guard = None
        try:
            with self.locked():
                guard = self.claim('control-' + req['sessionKey'], create=True)
                self.read(req); self.current(req)
            yield
        finally:
            if guard: guard.close()

    def _validate_row(self, row):
        require(type(row) is dict and set(row) == {'status', 'limits', 'createAttempted', 'createRequestId',
                 'inputId', 'requests', 'responses', 'stopIntents', 'requestedStopScope', 'submitCommitted', 'cursor'}, 'JOURNAL_INVALID')
        validate_status(row['status'])
        s = row['status']
        require(type(row['createAttempted']) is bool and identifier(row['createRequestId']) and identifier(row['inputId'])
                and type(row['requests']) is dict and len(row['requests']) <= 8
                and type(row['responses']) is dict and len(row['responses']) <= 128
                and type(row['stopIntents']) is dict and set(row['stopIntents']) <= {'turn', 'session'}
                and row['requestedStopScope'] in (None, 'turn', 'session') and type(row['submitCommitted']) is bool,
                'JOURNAL_INVALID')
        if SRQ_FENCE in row['responses']:
            require(self.target_id == 'wang' and row['responses'][SRQ_FENCE] is True, 'JOURNAL_INVALID')
        for key in IDENTITY:
            if key == 'expected': require(expected(s[key]), 'JOURNAL_INVALID')
            elif key == 'targetId': require(s[key] == self.target_id, 'JOURNAL_INVALID')
            elif key == 'turnId': require(type(s[key]) is str and TURN.fullmatch(s[key]), 'JOURNAL_INVALID')
            elif key == 'runId': require(type(s[key]) is str and RUN.fullmatch(s[key]), 'JOURNAL_INVALID')
            else: require(type(s[key]) is str and HEX.fullmatch(s[key]), 'JOURNAL_INVALID')
        return row

    def _match(self, row, req):
        self._validate_row(row)
        s = row['status']
        require(all(s[k] == req[k] for k in IDENTITY), 'BINDING_MISMATCH')
        require(req['nativeSessionId'] == s['nativeSessionId'], 'SID_MISMATCH')
        return row

    def read(self, req):
        return self._match(self._read(req['turnId']), req)

    def current(self, req):
        head = self._read('s-' + req['sessionKey'])
        require(type(head) is dict and head.get('anchorHash') == req['anchorHash'] and head.get('targetId') == req['targetId']
                and head.get('sessionKey') == req['sessionKey'] and type(head.get('turns')) is list
                and head['turns'] and head['turns'][-1] == req['turnId'], 'FOREIGN_TURN')
        return head

    def begin(self, req):
        validate_request(req); require(req['op'] == 'turn' and req['targetId'] == self.target_id, 'INVALID_REQUEST')
        with self.locked(create=True):
            require(not self.live('control-' + req['sessionKey']), 'SESSION_CONTROL_ACTIVE')
            anchor_name = 'a-' + req['anchorHash']
            try: anchor = self._read(anchor_name)
            except FileNotFoundError:
                anchor = {'sessionKey': req['sessionKey'], 'anchorHash': req['anchorHash']}
                self._write(anchor_name, anchor)
            require(anchor == {'sessionKey': req['sessionKey'], 'anchorHash': req['anchorHash']}, 'ANCHOR_KEY_CHANGED')
            try: head = self._read('s-' + req['sessionKey'])
            except FileNotFoundError:
                head = {'sessionKey': req['sessionKey'], 'anchorHash': req['anchorHash'], 'targetId': req['targetId'],
                        'turns': [], 'limits': req['limits']}
            require(set(head) == {'sessionKey', 'anchorHash', 'targetId', 'turns', 'limits'}
                    and head['sessionKey'] == req['sessionKey'] and head['anchorHash'] == req['anchorHash']
                    and head['targetId'] == req['targetId'] and type(head['turns']) is list and len(head['turns']) < 256,
                    'SESSION_BINDING_MISMATCH')
            require(head['limits'] == req['limits'], 'LIMITS_PINNED')
            require(req['turnId'] not in head['turns'], 'TURN_ALREADY_RECORDED')
            try: self._read(req['turnId'])
            except FileNotFoundError: pass
            else: raise Refusal('TURN_ALREADY_RECORDED')
            sid = None
            for tid in head['turns']:
                require(type(tid) is str and TURN.fullmatch(tid), 'JOURNAL_INVALID')
                row = self._validate_row(self._read(tid)); old = row['status']
                require(old['sessionKey'] == req['sessionKey'] and old['anchorHash'] == req['anchorHash'], 'JOURNAL_INVALID')
                if old['nativeSessionId']:
                    require(sid is None or sid == old['nativeSessionId'], 'STICKY_SID_CONFLICT'); sid = old['nativeSessionId']
                require(old['targetId'] == req['targetId'], 'JOURNAL_INVALID')
                require(not row['responses'].get(SRQ_FENCE), 'PRIOR_REQUESTS_UNCONFIRMED')
                require(old['state'] in TERMINAL, 'PRIOR_TURN_UNCONFIRMED')
            # Explicit same-task follow-ups may coexist with that task's background
            # delegations. Unverified activity must still never mean "all stopped".
            require(req['nativeSessionId'] == sid, 'STICKY_SID_REQUIRED')
            try: self._read('r-' + req['runId'])
            except FileNotFoundError: pass
            else: raise Refusal('RUN_ALREADY_RECORDED')
            s = {'v': 2, 'type': 'status', **{k: req[k] for k in IDENTITY}, 'nativeSessionId': sid,
                 'admissionId': None, 'generation': None, 'revision': 1, 'state': 'dispatching',
                 **{k: False for k in FLAGS}, 'resultText': None, 'usage': {}, 'updatedAt': int(self.clock() * 1000),
                 'pendingRequests': [], 'activity': activity_unknown(), 'toolEvents': [], 'code': None}
            row = {'status': s, 'limits': dict(req['limits']), 'createAttempted': False,
                   'createRequestId': 'native-create-' + req['sessionKey'],
                   'inputId': req['turnId'], 'requests': {}, 'responses': {}, 'stopIntents': {},
                   'requestedStopScope': None, 'submitCommitted': False, 'cursor': None}
            self._validate_row(row)
            head['turns'].append(req['turnId'])
            self._write('s-' + req['sessionKey'], head)  # reserve before any possible effect
            self._write('r-' + req['runId'], {'turnId': req['turnId'], 'sessionKey': req['sessionKey']})
            self._write(req['turnId'], row)
            return row

    def change(self, req, fn):
        with self.locked():
            row = self.read(req); before = json.loads(json.dumps(row['status']))
            result = fn(row)
            s = row['status']
            require(all(s[k] == before[k] for k in IDENTITY), 'IMMUTABLE_IDENTITY')
            for key in ('nativeSessionId', 'admissionId', 'generation'):
                require(before[key] is None or s[key] == before[key], 'STICKY_IDENTITY')
            for key in FLAGS:
                require(not before[key] or s[key], 'STICKY_FLAG')
            if before['state'] in TERMINAL:
                require(all(s[k] == before[k] for k in CORE), 'TERMINAL_FROZEN')
            s['revision'] = before['revision'] + 1; s['updatedAt'] = int(self.clock() * 1000)
            self._validate_row(row); self._write(req['turnId'], row)
            return row, result

    def observe(self, req):
        s = dict(self.read(req)['status'])
        if s['state'] not in TERMINAL:
            fresh = 0 <= int(self.clock() * 1000) - s['updatedAt'] <= 45000
            if not fresh or not self.live(req['runId']):
                s.update(state='unknown', code='WORKER_NOT_ACTIVE' if fresh else 'EVIDENCE_STALE')
        return s

    def workspace(self, req):
        # Called only from an approved turn. Not a tool confinement boundary.
        with self.directory(('workspaces', req['sessionKey'], 'outbox'), create=True): pass
        return str(self.home / 'otto-native' / 'workspaces' / req['sessionKey'])


@contextlib.asynccontextmanager
async def real_connection(target_id='lin', proof=None):
    """Explicit existing-owner attach; endpoint proof stays separate from the raw descriptor."""
    target = target_spec(target_id); home = target['profileId']
    os.environ['HERMES_HOME'] = home; os.environ.pop('HERMES_PROFILE', None)
    sys.dont_write_bytecode = True
    sys.path.insert(0, target['sourceDirectory'])
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        from hermes_cli.gateway_runtime import discover_gateway_endpoint
        from hermes_cli.gateway_client import connect_gateway
    discovery = await asyncio.to_thread(discover_gateway_endpoint, Path(home), timeout=5)
    require(discovery.state == 'ready' and discovery.endpoint is not None, 'EXISTING_OWNER_NOT_READY')
    endpoint = discovery.endpoint
    require(endpoint.profile_id == home and endpoint.runtime_protocol == 1, 'DISCOVERY_MISMATCH')
    async with connect_gateway(endpoint=endpoint) as client:
        descriptor = await client.rpc('runtime.describe', _timeout=20)
        require(type(descriptor) is dict and descriptor.get('profile_id') == home
                and descriptor.get('instance_id') == endpoint.instance_id
                and type(descriptor.get('authority_epoch')) is int
                and descriptor['authority_epoch'] > 0, 'RUNTIME_CHANGED')
        if proof is not None: proof['endpoint'] = endpoint
        yield client, descriptor


def identity(descriptor, owner=None, target_id='lin', endpoint=None):
    target = target_spec(target_id); home = target['profileId']
    require(type(descriptor) is dict and descriptor.get('profile_id') == home
            and expected({'instanceId': descriptor.get('instance_id'), 'authorityEpoch': descriptor.get('authority_epoch')}),
            'RUNTIME_IDENTITY_MISMATCH')
    if owner is not None:
        require(owner == {'instanceId': descriptor['instance_id'], 'authorityEpoch': descriptor['authority_epoch']}, 'RUNTIME_CHANGED')
    create = descriptor.get('session_create')
    params = create.get('parameters') if type(create) is dict else None
    out = {'v': 2, 'type': 'identity', 'targetId': target_id, 'profileId': home,
           'instanceId': descriptor['instance_id'], 'authorityEpoch': descriptor['authority_epoch'],
           'textOnlySupported': type(params) is list and 'text_only' in params, 'existingOwnerOnly': True}
    if target['auditedCodeSha']:
        code = descriptor.get('code_sha')
        if code is None:
            require(endpoint is not None and endpoint.profile_id == home and endpoint.runtime_protocol == 1
                    and endpoint.instance_id == descriptor['instance_id']
                    and endpoint.authority_epoch == descriptor['authority_epoch'], 'NORMAL_FACTORY_UNVERIFIED')
            code = getattr(endpoint, 'code_sha', None)
        require(code == target['auditedCodeSha'], 'NORMAL_FACTORY_UNVERIFIED')
        require(type(params) is list and 'text_only' not in params and set(normal_launch('', {'maxIterations': 1, 'runBudget': 30}, target_id)) <= set(params)
                and 'request_id' in params and 'tool' in create.get('sources', [])
                and {'durable-admission-v1', 'event-replay-v1', 'local-cli-create-v1'} <= set(descriptor.get('capabilities') or []), 'NORMAL_FACTORY_UNVERIFIED')
        out.update(runtimeCodeSha=code, normalPolicyVerified=True)
    return out


def normal_launch(cwd, limits, target_id='lin'):
    out = {'source': 'tool', 'cwd': cwd, 'cwd_explicit': True, 'safe_mode': False,
           'ignore_user_config': False, 'ignore_rules': False, 'follow_profile_config': True,
           'yolo': False, 'accept_hooks': False, 'max_turns': limits['maxIterations'], 'run_budget': limits['runBudget']}
    if target_spec(target_id)['normalPolicy'] == 'explicit-text-only-false': out['text_only'] = False
    return out


def profile_info(info, cwd, limits, target_id='lin'):
    target = target_spec(target_id)
    require(type(info) is dict and info.get('profile_id') == target['profileId'] and info.get('source') == 'tool', 'NATIVE_POLICY_UNVERIFIED')
    launch = info.get('launch_request'); must = normal_launch(cwd, limits, target_id)
    forbidden = ('toolsets', 'skills', 'editor', 'api_key', 'base_url')
    if target['auditedCodeSha']: forbidden += ('text_only',)  # SDK may echo an owner-resolved model/provider.
    require(type(launch) is dict and all(type(launch.get(k)) is type(v) and launch.get(k) == v for k, v in must.items())
            and not any(k in launch for k in forbidden), 'NATIVE_POLICY_UNVERIFIED')
    # Inherited tools/routing, never a synthetic zero-tool or fallback Agent.


def checked_receipt(value, status):
    require(type(value) is dict and value.get('ref') == {'profile_id': target_spec(status['targetId'])['profileId'], 'session_id': status['nativeSessionId']}
            and identifier(value.get('admission_id')) and value.get('authority_epoch') == status['expected']['authorityEpoch']
            and type(value.get('authority_epoch')) is int
            and (status['admissionId'] is None or status['admissionId'] == value['admission_id'])
            and value.get('status') in ('queued', 'started', 'terminal', 'unknown'), 'RECEIPT_IDENTITY_MISMATCH')
    gen = value.get('execution_generation')
    require(gen is None or type(gen) is int and gen >= 0, 'RECEIPT_GENERATION_MISMATCH')
    require(status['generation'] is None or gen == status['generation'], 'RECEIPT_GENERATION_MISMATCH')
    return value


class Worker:
    def __init__(self, request, store, emit, connection=real_connection, poll_seconds=1, receipt_seconds=720, commit_seconds=120):
        self.req = validate_request(request); self.store = store; self.emit = emit
        self.target = target_spec(self.req['targetId']); self.endpoint_proof = {}
        require(store.target_id == self.req['targetId'], 'STORE_TARGET_MISMATCH')
        self.connection = (lambda: real_connection(self.req['targetId'], self.endpoint_proof)) if connection is real_connection else connection
        self.poll_seconds, self.receipt_seconds = poll_seconds, receipt_seconds
        self.client = None; self.control_lock = asyncio.Lock(); self.event_lock = asyncio.Lock()
        self.backlog = []; self.replay_needed = False
        self.commit_seconds = commit_seconds; self.changed = asyncio.Event(); self.input_ended = False
        self.connection_closing = False

    def current_request(self):
        req = dict(self.req)
        row = self.store._read(req['turnId'])
        req['nativeSessionId'] = row['status']['nativeSessionId']
        return req

    def row(self):
        return self.store.read(self.current_request())

    def change(self, fn):
        row, result = self.store.change(self.current_request(), fn)
        self.emit(row['status']); return row, result

    def patch(self, **changes):
        return self.change(lambda row: row['status'].update(changes))[0]['status']

    def uncertain(self, code):
        s = self.row()['status']
        # Terminal execution evidence and its specific diagnosis win over later
        # channel/recovery/control noise. Activity may still become unverified.
        if self.srq_fenced(): code = 'SRQ_REPLAY_UNCONFIRMED'
        elif s['state'] in TERMINAL and s['code'] is not None: code = s['code']
        return self.patch(**({'state': 'unknown'} if s['state'] not in TERMINAL else {}), code=code,
                          activity=activity_unknown())

    @contextlib.asynccontextmanager
    async def turn_connection(self):
        self.connection_closing = False
        async with self.connection() as connection:
            try: yield connection
            finally:
                # This runs BEFORE the client's __aexit__ can enqueue its normal
                # disconnect sentinel. It is not a remote stop or a new failure.
                self.connection_closing = True

    def runtime_identity(self, descriptor, owner=None):
        return identity(descriptor, owner, self.req['targetId'], self.endpoint_proof.get('endpoint'))

    async def resume_snapshot(self, session_id, timeout):
        require(session_id == self.row()['status']['nativeSessionId'], 'SID_MISMATCH')
        options = {'omit_messages': True} if self.target['resumeOmitMessages'] else {}
        snapshot = await self.client.rpc('session.resume', session_id=session_id, _timeout=timeout, **options)
        return self.discard_history(snapshot)

    def discard_history(self, snapshot):
        if not self.target['resumeOmitMessages'] and type(snapshot) is dict:
            for key in ('messages', 'display_messages', 'history'): snapshot.pop(key, None)
        return snapshot

    def srq_fenced(self):
        return not self.target['openRequestsSnapshot'] and self.row()['responses'].get(SRQ_FENCE) is True

    def replay_gap(self):
        self.replay_needed = True
        if self.target['openRequestsSnapshot']:
            self.patch(code='EVENT_REPLAY_GAP', activity=activity_unknown()); return
        def fence(row):
            row['responses'][SRQ_FENCE] = True
            s = row['status']
            if s['state'] not in TERMINAL: s['state'] = 'unknown'
            s['code'] = 'SRQ_REPLAY_UNCONFIRMED'
            s['activity'] = activity_unknown()
        self.change(fence); self.replay_needed = False; self.changed.set()

    async def _snapshot(self, create=False):
        row = self.row(); s = row['status']; cwd = self.store.workspace(self.req)
        if create:
            self.change(lambda r: r.update(createAttempted=True))
            if self.row()['status']['stopRequested']: return False
            snapshot = await self.client.rpc('session.create', _timeout=45, request_id=row['createRequestId'],
                                             **normal_launch(cwd, row['limits'], self.req['targetId']))
            self.discard_history(snapshot)
            require(type(snapshot) is dict and identifier(snapshot.get('session_id'))
                    and snapshot.get('stored_session_id') == snapshot['session_id'], 'CREATE_IDENTITY_MISMATCH')
            # Persist minted SID BEFORE any validation that might fail. It can never be replaced.
            self.patch(nativeSessionId=snapshot['session_id'])
            s = self.row()['status']
        else:
            snapshot = await self.resume_snapshot(s['nativeSessionId'], 45)
        require(type(snapshot) is dict and snapshot.get('session_id') == s['nativeSessionId']
                and identifier(snapshot.get('stored_session_id'))  # physical compression lineage may move
                and type(snapshot.get('authority_epoch')) is int
                and snapshot['authority_epoch'] == s['expected']['authorityEpoch'], 'SNAPSHOT_IDENTITY_MISMATCH')
        profile_info(snapshot.get('info'), cwd, row['limits'], self.req['targetId'])
        if create:
            require(snapshot.get('running') is False and snapshot.get('pending') == []
                    and snapshot.get('prompts') == []
                    and (not self.target['openRequestsSnapshot'] or not snapshot.get('open_requests')), 'SESSION_NOT_IDLE')
        else:
            # The same task may still own background work; admit the explicit new
            # user turn to the native FIFO, never replay an older admission.
            require(snapshot.get('execution_state') != 'unknown' and type(snapshot.get('pending')) is list
                    and not any(type(p) is dict and p.get('status') == 'unknown' for p in snapshot['pending']),
                    'SESSION_EXECUTION_UNKNOWN')
        return True

    def accept_receipt(self, receipt):
        s = self.row()['status']; checked_receipt(receipt, s)
        def update(row):
            out = row['status']; kind = receipt['status']; fenced = row['responses'].get(SRQ_FENCE) is True
            out.update(admissionId=receipt['admission_id'], admitted=True,
                       started=out['started'] or kind == 'started' or receipt.get('execution_generation') is not None)
            if receipt.get('execution_generation') is not None: out['generation'] = receipt['execution_generation']
            if out['state'] in TERMINAL:
                if fenced: out['code'] = 'SRQ_REPLAY_UNCONFIRMED'
                return
            if kind == 'terminal':
                result = receipt.get('result'); outcome = receipt.get('outcome')
                # Native queued cancellation only settles the admission row: it
                # never ran and has no execution-result archive. Do not require
                # model output to prove that exact unstarted admission stopped.
                if (result is None and outcome == 'cancelled' and
                        receipt.get('execution_generation') is None and not out['started']):
                    out.update(state='stopped', resultText=None, usage={}, usageObserved=False,
                               pendingRequests=out['pendingRequests'] if fenced else [], code='SRQ_REPLAY_UNCONFIRMED' if fenced else 'CANCELLED_BEFORE_START')
                    if not fenced: row['requests'] = {}
                    return
                require(type(result) is dict, 'TERMINAL_RESULT_UNVERIFIED')
                if outcome in ('cancelled', 'interrupted'):
                    state = 'stopped'
                elif outcome == 'failed' or result.get('failed') or result.get('error'):
                    state = 'failed'
                elif outcome == 'completed' and result.get('completed') is True and not result.get('partial') and not result.get('interrupted'):
                    state = 'succeeded'
                else:
                    raise Refusal('TERMINAL_RESULT_UNVERIFIED')
                raw = result.get('final_response')
                require(type(raw) is str, 'TERMINAL_RESULT_UNVERIFIED')
                usage = usage_view(receipt.get('usage'))
                out.update(state=state, resultText=scrub(raw, 16384), usage=usage, usageObserved=bool(usage),
                           pendingRequests=out['pendingRequests'] if fenced else [],
                           code='SRQ_REPLAY_UNCONFIRMED' if fenced else ('RESULT_TRUNCATED' if len(raw.encode('utf-8')) > 16384 else None))
                if not fenced: row['requests'] = {}
            elif kind == 'unknown': out.update(state='unknown', code='REMOTE_EXECUTION_UNKNOWN')
            elif out['state'] != 'unknown': out['state'] = 'stop_requested' if out['stopRequested'] else 'running'
        status = self.change(update)[0]['status']
        if status['state'] in TERMINAL:
            self.backlog.clear(); self.replay_needed = False
        elif s['generation'] is None and status['generation'] is not None:
            # No await: consume older pre-binding frames before event_loop can
            # see a later seq and advance past an approval in the backlog.
            self.drain_backlog()
        return self.row()['status']

    def drain_backlog(self):
        s = self.row()['status']
        if s['state'] in TERMINAL:
            self.backlog.clear(); self.replay_needed = False; return
        if not s['admissionId'] or s['generation'] is None: return
        backlog, self.backlog = self.backlog, []
        for frame in backlog:
            try: self.event(frame)
            except Exception: self.uncertain('EVENT_UNVERIFIED')

    def can_replay(self):
        s = self.row()['status']
        return s['state'] not in TERMINAL and s['admissionId'] is not None and s['generation'] is not None and not self.srq_fenced()

    async def sync_events(self):
        async with self.event_lock:
            self.drain_backlog()
            if self.replay_needed and self.can_replay(): await self._catch_up()

    async def activity(self):
        s = self.row()['status']
        if not s['nativeSessionId']: return self.patch(activity=activity_unknown())
        try:
            # A fake/test or future audited adapter may provide a COMPLETE activity witness.
            # Current canonical subagent.list hard-codes delegations=[]; that is NOT proof.
            proof = None if self.target['auditedCodeSha'] else getattr(self.client, 'activity_proof', None)
            if proof is not None:
                a = await proof(s['nativeSessionId'], s['admissionId'], s['generation'])
                require(type(a) is dict and set(a) == {'processes', 'delegations', 'verified'}
                        and a.get('verified') is True and all(type(a[k]) is int and 0 <= a[k] <= 100000
                        for k in ('processes', 'delegations')), 'ACTIVITY_UNVERIFIED')
            else:
                p = await self.client.rpc('process.list', session_id=s['nativeSessionId'], _timeout=15)
                require(type(p) is dict and type(p.get('processes')) is list, 'ACTIVITY_UNVERIFIED')
                count = sum(x.get('status') in ('running', 'starting', 'waiting') for x in p['processes'] if type(x) is dict)
                a = {'processes': count, 'delegations': None, 'verified': False}
            return self.patch(activity=a)
        except Exception:
            return self.patch(activity=activity_unknown())

    async def event_loop(self):
        while True:
            frame = await self.client.events.get()
            if isinstance(frame, BaseException):
                if not self.connection_closing:
                    if not self.target['openRequestsSnapshot']: self.replay_gap()
                    elif self.row()['status']['state'] not in TERMINAL: self.uncertain('EVENT_CHANNEL_UNCONFIRMED')
                return
            try:
                # Serialize event mutation with replay/snapshot, but never with
                # control_lock: an urgent precise cancel must not wait here.
                async with self.event_lock:
                    self.event(frame)
                    if self.replay_needed and self.can_replay(): await self._catch_up()
            except Exception:
                if not self.connection_closing:
                    if not self.target['openRequestsSnapshot']: self.replay_gap()
                    elif self.row()['status']['state'] not in TERMINAL: self.uncertain('EVENT_UNVERIFIED')

    async def catch_up(self):
        async with self.event_lock:
            if self.can_replay(): await self._catch_up()

    async def _catch_up(self):
        # Caller holds event_lock. A queued receipt has no generation yet;
        # preserve its recovery obligation until a started receipt binds it.
        if not self.can_replay(): return
        if not self.target['openRequestsSnapshot']:
            self.replay_gap(); return
        row = self.row(); s = row['status']; cursor = row['cursor']
        if cursor:
            replay = await self.client.rpc('session.events.since', session_id=s['nativeSessionId'],
                replay_epoch=cursor['epoch'], last_sequence=cursor['sequence'], _timeout=20)
            require(type(replay) is dict, 'EVENT_REPLAY_UNVERIFIED')
            if not self.can_replay(): return
            if replay.get('snapshot_required') is False:
                for event in replay.get('events', [])[:4096]:
                    self.event({'method': 'event', 'params': event})
        if not self.can_replay(): return
        snapshot = await self.resume_snapshot(s['nativeSessionId'], 30)
        # A terminal receipt may arrive while the snapshot RPC is awaiting;
        # never resurrect its old prompts or roll back its terminal evidence.
        if not self.can_replay(): return
        require(type(snapshot) is dict and snapshot.get('session_id') == s['nativeSessionId']
                and snapshot.get('authority_epoch') == s['expected']['authorityEpoch']
                and snapshot.get('execution_generation') == s['generation'], 'SNAPSHOT_IDENTITY_MISMATCH')
        seq, epoch = snapshot.get('last_sequence'), snapshot.get('replay_epoch')
        require(type(seq) is int and seq >= 0 and identifier(epoch), 'EVENT_REPLAY_UNVERIFIED')
        current = self.row()['cursor']
        if current and current['epoch'] == epoch and seq < current['sequence']:
            self.replay_needed = True  # keep the newer evidence; never clear requests from a stale snapshot
            return
        self.change(lambda r: (r.update(requests={}), r['status'].update(pendingRequests=[])))
        for prompt in snapshot.get('prompts', [])[:8]:
            if type(prompt) is dict and prompt.get('execution_generation') == s['generation']:
                kind = prompt.get('kind')
                if kind in ('approval', 'clarify'):
                    self.event({'method': 'event', 'params': {'session_id': s['nativeSessionId'],
                        'authority_epoch': s['expected']['authorityEpoch'], 'execution_generation': s['generation'],
                        'admission_id': s['admissionId'], 'type': kind + '.request', 'payload': prompt}})
        for request in snapshot.get('open_requests', [])[:8]:
            if type(request) is dict: self.event(request)
        self.change(lambda r: r.update(cursor={'sequence': seq, 'epoch': epoch}))
        self.replay_needed = False

    def event(self, frame):
        if type(frame) is not dict or type(frame.get('params')) is not dict: return
        s = self.row()['status']; params = frame['params']
        if params.get('session_id') != s['nativeSessionId'] or self.srq_fenced(): return
        if s['state'] in TERMINAL:
            if not self.target['openRequestsSnapshot'] and params.get('type') == 'session.replay_gap': self.replay_gap()
            return
        if not s['admissionId'] or s['generation'] is None:
            if len(self.backlog) < 32: self.backlog.append(frame)
            elif not self.target['openRequestsSnapshot']: self.replay_gap()
            else: self.replay_needed = True
            return
        if frame.get('method') != 'event':
            if frame.get('method') == 'clarify' and type(frame.get('id')) is str and frame['id'].startswith('srq-'):
                for q in params.get('questions', [])[:8]:
                    if type(q) is dict and identifier(q.get('qid')) and q['qid'] not in (params.get('answers') or {}):
                        self.add_request('q-' + digest([frame['id'], q['qid']])[:40], 'clarify',
                            q.get('question', ''), q.get('choices') or [],
                            {'method': 'clarify.lock', 'request_id': frame['id'], 'question_id': q['qid'],
                             'generation': s['generation']})
            return
        kind = params.get('type'); payload = params.get('payload') or {}
        if kind == 'session.replay_gap':
            self.replay_gap(); return
        if params.get('authority_epoch') not in (None, s['expected']['authorityEpoch']): return
        seq, epoch = params.get('seq'), params.get('replay_epoch')
        cursor = self.row()['cursor']
        if type(seq) is int and seq >= 0 and identifier(epoch):
            if cursor:
                if cursor['epoch'] == epoch and seq <= cursor['sequence']: return
                if cursor['epoch'] != epoch or seq > cursor['sequence'] + 1:
                    self.replay_gap(); return
            # Watermarks belong to the whole SID stream, not just one admission.
            # Track interleaved queue/background metadata without exposing its
            # requests as this main turn's approval cards.
            self.change(lambda r: r.update(cursor={'sequence': seq, 'epoch': epoch}))
        if not (params.get('authority_epoch') == s['expected']['authorityEpoch']
                and type(params.get('execution_generation')) is int
                and params['execution_generation'] == s['generation']
                and params.get('admission_id') == s['admissionId']): return
        if type(payload) is not dict: return
        if kind in ('approval.request', 'clarify.request'):
            prompt_id = payload.get('prompt_id')
            if not identifier(prompt_id): return
            if kind == 'approval.request':
                self.add_request(prompt_id, 'approval', '\n'.join((str(payload.get('description') or ''),
                    str(payload.get('command') or ''),
                    json.dumps(payload['edit'], ensure_ascii=False) if type(payload.get('edit')) is dict else '')),
                    payload.get('choices') or [],
                    {'method': 'approval.respond', 'prompt_id': prompt_id, 'generation': s['generation']})
            else:
                self.add_request(prompt_id, 'clarify', payload.get('question') or '', payload.get('choices') or [],
                    {'method': 'clarify.respond', 'prompt_id': prompt_id, 'generation': s['generation']})
        elif kind in ('approval.settled', 'clarify.settled', 'request.cancel'):
            pid = payload.get('prompt_id') or payload.get('id')
            def remove(row):
                row['requests'] = {k: v for k, v in row['requests'].items()
                    if k != pid and v['route'].get('request_id') != pid}
                row['status']['pendingRequests'] = [v['public'] for v in row['requests'].values()]
            self.change(remove)
        elif kind in ('tool.start', 'tool.complete'):
            name = payload.get('name')
            if not identifier(name): return
            item = {'name': name, 'status': 'started' if kind == 'tool.start' else 'completed',
                    'summary': 'Tool execution started' if kind == 'tool.start' else 'Tool execution completed'}
            self.change(lambda row: row['status'].update(toolEvents=(row['status']['toolEvents'] + [item])[-12:]))

    def add_request(self, rid, kind, prompt, choices, route):
        options = []
        if kind == 'approval':
            for choice in ('once', 'deny'):
                if choice in choices: options.append({'id': choice, 'label': choice, 'decision': choice})
            require(options, 'APPROVAL_OPTIONS_UNSUPPORTED')
        else:
            for i, label in enumerate(choices[:16]):
                if type(label) is str and scrub(label, 256) == label:
                    options.append({'id': 'choice-' + str(i), 'label': label})
            options += [{'id': 'text', 'label': 'Answer with text'}, {'id': 'skip', 'label': 'Skip'}]
        public = {'requestId': rid, 'kind': kind, 'title': 'Approval required' if kind == 'approval' else 'Question',
                  'prompt': scrub(prompt, 4096), 'options': options, 'allowsText': kind == 'clarify'}
        public['requestHash'] = digest([self.row()['status']['nativeSessionId'], self.row()['status']['generation'], public, route])
        def add(row):
            if rid in row['requests']:
                require(row['requests'][rid]['public'] == public, 'REQUEST_CHANGED'); return
            require(len(row['requests']) < 8, 'PENDING_LIMIT')
            if rid in row['responses']: return  # an attempted answer is never offered as a new operation
            row['requests'][rid] = {'public': public, 'route': route}
            row['status']['pendingRequests'] = [v['public'] for v in row['requests'].values()]
        self.change(add)

    async def controls(self, incoming):
        try:
            await self._controls(incoming)
        except Refusal as error:
            self.emit({'v': 2, 'type': 'error', 'code': error.code})
        except Exception:
            self.emit({'v': 2, 'type': 'error', 'code': 'INPUT_UNCONFIRMED'})
        finally:
            self.input_ended = True; self.changed.set()

    async def _controls(self, incoming):
        async for request in incoming:
            try:
                if type(request) is dict and request.get('op') == 'submit':
                    require(set(request) == {'v', 'op', 'runId'} and type(request.get('v')) is int
                            and request['v'] == 2 and request['runId'] == self.req['runId'], 'INVALID_SUBMIT_COMMIT')
                    def commit(row):
                        require(not row['submitCommitted'], 'COMMIT_ALREADY_RECEIVED')
                        require(row['status']['code'] == 'SESSION_READY_AWAITING_SUBMIT'
                                and row['status']['state'] == 'dispatching' and not row['status']['submitAttempted']
                                and row['status']['nativeSessionId'] and not row['status']['stopRequested']
                                and not self.srq_fenced(), 'COMMIT_NOT_READY')
                        row['submitCommitted'] = True
                    self.change(commit); self.changed.set()
                    continue
                req = validate_request(request)
                require(req['op'] in ('stop', 'respond'), 'INVALID_CONTROL')
                self.store.read(req); self.store.current(req)
                if req['op'] == 'stop': await self.stop(req)
                else: await self.respond(req)
            except Refusal as error:
                self.emit({'v': 2, 'type': 'error', 'code': error.code})
            except Exception:
                self.emit({'v': 2, 'type': 'error', 'code': 'CONTROL_UNCONFIRMED'})

    def response_check(self, req):
        row = self.store.read(req); self.store.current(req)
        require(not self.srq_fenced(), 'SRQ_REPLAY_UNCONFIRMED')
        require(len(row['responses']) < (127 if not self.target['openRequestsSnapshot'] else 128), 'RESPONSE_LIMIT')
        s = row['status']; rid = req['requestId']; pending = row['requests'].get(rid)
        require(s['state'] not in TERMINAL and s['admitted'] and type(s['generation']) is int, 'RESPONSE_NOT_ACTIVE')
        require(pending and pending['public']['requestHash'] == req['requestHash'], 'REQUEST_HASH_MISMATCH')
        require(rid not in row['responses'], 'RESPONSE_ALREADY_ATTEMPTED')
        require(any(o['id'] == req['response']['optionId'] for o in pending['public']['options']), 'RESPONSE_OPTION_REFUSED')
        require(req['response']['optionId'] == 'text' or 'text' not in req['response'], 'RESPONSE_TEXT_REFUSED')

    async def respond(self, req):
        async with self.control_lock:
            self.response_check(req)
            row = self.row(); s = row['status']; rid = req['requestId']
            require(s['state'] not in TERMINAL and s['admitted'] and type(s['generation']) is int, 'RESPONSE_NOT_ACTIVE')
            pending = row['requests'].get(rid)
            require(pending and pending['public']['requestHash'] == req['requestHash'], 'REQUEST_HASH_MISMATCH')
            require(rid not in row['responses'], 'RESPONSE_ALREADY_ATTEMPTED')
            option = next((o for o in pending['public']['options'] if o['id'] == req['response']['optionId']), None)
            require(option is not None, 'RESPONSE_OPTION_REFUSED')
            if option['id'] == 'text': answer = bounded_text(req['response'].get('text', ''), 4096)
            else:
                require('text' not in req['response'], 'RESPONSE_TEXT_REFUSED')
                answer = '' if option['id'] == 'skip' else option['label']
            route = pending['route']
            require(route['generation'] == s['generation'] and route['method'] in
                    ('approval.respond', 'clarify.respond', 'clarify.lock'), 'STALE_REQUEST')
            if route['method'] == 'approval.respond':
                require(option.get('decision') in ('once', 'deny'), 'RESPONSE_OPTION_REFUSED')
                args = {'session_id': s['nativeSessionId'], 'execution_generation': s['generation'],
                        'prompt_id': route['prompt_id'], 'choice': option['decision']}
            elif route['method'] == 'clarify.respond':
                args = {'session_id': s['nativeSessionId'], 'execution_generation': s['generation'],
                        'prompt_id': route['prompt_id'], 'answer': answer}
            else:
                args = {'request_id': route['request_id'], 'question_id': route['question_id'], 'answer': answer}
            self.change(lambda r: r['responses'].update({rid: {'requestHash': req['requestHash'], 'state': 'intent'}}))
            try:
                result = await self.client.rpc(route['method'], _timeout=20, **args)
                require(type(result) is dict and result.get('status') in ('resolved', 'already_resolved', 'ok', 'expired'),
                        'RESPONSE_UNCONFIRMED')
            except Exception:
                self.uncertain('RESPONSE_UNCONFIRMED'); return
            def done(r):
                r['responses'][rid]['state'] = 'answered'
                r['requests'].pop(rid, None)
                r['status']['pendingRequests'] = [v['public'] for v in r['requests'].values()]
            self.change(done)

    def stop_fence(self, req):
        self.store.read(req); self.store.current(req)
        require(not self.srq_fenced(), 'SRQ_REPLAY_UNCONFIRMED')
        def fence(row):
            row['status']['stopRequested'] = True
            if row['requestedStopScope'] != 'session': row['requestedStopScope'] = req['scope']
            if row['status']['state'] not in TERMINAL | {'unknown'}: row['status']['state'] = 'stop_requested'
        result = self.change(fence); self.changed.set(); return result

    async def stop(self, req):
        async with self.control_lock, self.store.control(req):
            self.stop_fence(req)
            row = self.row(); s = row['status']; scope = req['scope']
            if scope in row['stopIntents']: return
            if not s['admissionId']:
                if s['submitAttempted'] or row['createAttempted'] and not s['nativeSessionId']:
                    self.uncertain('STOP_ADMISSION_UNKNOWN')
                elif s['state'] not in TERMINAL:
                    self.patch(state='stopped', code='STOPPED_BEFORE_SUBMIT')
                return
            self.change(lambda r: r['stopIntents'].update({scope: 'intent'}))
            try:
                receipt = await self.client.rpc('prompt.receipt', session_id=s['nativeSessionId'],
                    admission_id=s['admissionId'], include_result=True, _timeout=15)
                checked_receipt(receipt, s)
                if receipt['status'] == 'started' and self.target['auditedCodeSha']:
                    self.accept_receipt(receipt)
                    require(not self.srq_fenced() and type(receipt.get('execution_generation')) is int, 'STOP_GENERATION_UNVERIFIED')
                    await self.client.rpc('session.interrupt', session_id=s['nativeSessionId'],
                                          execution_generation=receipt['execution_generation'], _timeout=20)
                    s = self.row()['status']
                elif receipt['status'] in ('queued', 'started'):
                    ack = await self.client.rpc('prompt.cancel', session_id=s['nativeSessionId'],
                                                admission_id=s['admissionId'], _timeout=20)
                    checked_receipt(ack, s)  # ACK is NOT terminal / all stopped proof
                elif receipt['status'] == 'unknown':
                    raise Refusal('REMOTE_EXECUTION_UNKNOWN')
                if scope == 'session':
                    require(type(receipt.get('execution_generation')) is int and s['generation'] is not None,
                            'STOP_GENERATION_UNVERIFIED')
                    await self.client.rpc('process.stop', session_id=s['nativeSessionId'], _timeout=20)
                self.change(lambda r: r['stopIntents'].update({scope: 'requested'}))
            except Exception:
                self.uncertain('STOP_UNCONFIRMED'); return
            await self.activity()

    async def poll(self):
        deadline = time.monotonic() + self.receipt_seconds
        while True:
            s = self.row()['status']
            receipt = await self.client.rpc('prompt.receipt', session_id=s['nativeSessionId'], admission_id=s['admissionId'],
                                            include_result=True, _timeout=15)
            s = self.accept_receipt(receipt)
            # Covers an overflow/gap learned by synchronous pre-binding replay,
            # even if the event channel is now idle or its subscription retired.
            # A terminal receipt needs no replay and must not await its stale
            # snapshot lock; turn cleanup will cancel that event consumer.
            if s['state'] not in TERMINAL: await self.sync_events()
            s = self.row()['status']
            if s['state'] in TERMINAL:
                await self.activity(); return
            if receipt['status'] == 'unknown': return
            if time.monotonic() >= deadline:
                self.uncertain('RECEIPT_TIMEOUT'); return
            await asyncio.sleep(self.poll_seconds)

    async def wait_submit_commit(self):
        deadline = time.monotonic() + self.commit_seconds
        while True:
            self.changed.clear()
            row = self.row(); s = row['status']
            if self.srq_fenced(): return False
            if s['stopRequested'] or s['state'] in TERMINAL:
                if s['state'] not in TERMINAL:
                    self.patch(state='stopped', code='STOPPED_BEFORE_SUBMIT')
                return False
            if row['submitCommitted']: return True
            remaining = deadline - time.monotonic()
            if self.input_ended or remaining <= 0:
                self.patch(state='failed', code='NO_SUBMIT_COMMIT'); return False
            try: await asyncio.wait_for(self.changed.wait(), remaining)
            except asyncio.TimeoutError:
                self.patch(state='failed', code='NO_SUBMIT_COMMIT'); return False

    async def turn(self, incoming=None):
        # Consent/limits validated BEFORE any own-tree creation, including claims/workspace.
        claims = []
        listener = drain = heartbeat = None
        try:
            claims.append(self.store.claim('s-' + self.req['sessionKey'], create=True))
            claims.append(self.store.claim(self.req['runId'], create=True))
            row = self.store.begin(self.req); self.emit(row['status'])
            if incoming is not None: listener = asyncio.create_task(self.controls(incoming))
            else: self.input_ended = True
            async with self.turn_connection() as (client, descriptor):
                self.client = client; self.emit(self.runtime_identity(descriptor, self.req['expected']))
                drain = asyncio.create_task(self.event_loop())
                if self.row()['status']['stopRequested']: return
                if not await self._snapshot(create=row['status']['nativeSessionId'] is None): return
                s = self.row()['status']
                if self.srq_fenced(): return
                if s['stopRequested']:
                    self.patch(state='stopped', code='STOPPED_BEFORE_SUBMIT'); return
                self.patch(state='dispatching', code='SESSION_READY_AWAITING_SUBMIT')
                if not await self.wait_submit_commit(): return
                self.patch(submitAttempted=True, code=None)
                if self.row()['status']['stopRequested']:
                    self.uncertain('SUBMISSION_FENCED'); return
                receipt = await client.rpc('prompt.submit', session_id=s['nativeSessionId'], input_id=row['inputId'],
                    text=self.req['text'], finite=False, unattended=False, clarify_batch=False, _timeout=30)
                self.accept_receipt(receipt)
                latest = self.row()
                if latest['status']['stopRequested']:
                    stop = self.current_request(); stop['op'] = 'stop'
                    stop['scope'] = latest['requestedStopScope'] or 'turn'
                    await self.stop(stop)
                await self.poll()
        except Exception as error:
            import traceback; traceback.print_exc(file=sys.stderr)
            try:
                row = self.row()
                if row['createAttempted'] or row['status']['submitAttempted']:
                    self.uncertain(error.code if isinstance(error, Refusal) else 'GATEWAY_UNCONFIRMED')
                else:
                    self.patch(state='failed', code=error.code if isinstance(error, Refusal) else 'OWNER_UNAVAILABLE')
            except Exception:
                self.emit({'v': 2, 'type': 'error', 'code': error.code if isinstance(error, Refusal) else 'JOURNAL_UNCONFIRMED'})
        finally:
            for task in (listener, drain, heartbeat):
                if task:
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError): await task
            self.client = None
            for claim in reversed(claims): claim.close()

    async def recover(self):
        self.store.read(self.req)
        async with self.connection() as (client, descriptor):
            self.client = client
            try:
                self.runtime_identity(descriptor, self.req['expected'])
                s = self.row()['status']
                if s['admissionId'] is None:
                    self.uncertain('RECOVERY_ADMISSION_UNKNOWN'); return
                receipt = await client.rpc('prompt.receipt', session_id=s['nativeSessionId'], admission_id=s['admissionId'],
                                            include_result=True, _timeout=20)
                self.accept_receipt(receipt)
                await self.activity()
            except Exception as error:
                self.uncertain(error.code if isinstance(error, Refusal) else 'RECOVERY_UNCONFIRMED')
            finally:
                self.client = None

    async def standalone_control(self):
        self.store.read(self.req); self.store.current(self.req)
        if self.req['op'] == 'stop': self.stop_fence(self.req)  # durable even if owner discovery fails
        else: self.response_check(self.req)
        try:
            async with self.connection() as (client, descriptor):
                self.client = client
                self.runtime_identity(descriptor, self.req['expected'])
                if self.req['op'] == 'respond':
                    s = self.row()['status']
                    snapshot = await self.resume_snapshot(s['nativeSessionId'], 20)
                    require(snapshot.get('session_id') == s['nativeSessionId']
                            and snapshot.get('authority_epoch') == s['expected']['authorityEpoch']
                            and snapshot.get('execution_generation') == s['generation'], 'STALE_REQUEST')
                    await self.respond(self.req)
                else:
                    await self.stop(self.req)
        except Exception as error:
            if self.req['op'] != 'stop': raise
            self.uncertain(error.code if isinstance(error, Refusal) else 'STOP_UNCONFIRMED')
        finally:
            self.client = None

    async def execute(self, incoming=None):
        op = self.req['op']
        if op == 'inspect':
            async with self.connection() as (_, descriptor): self.emit(self.runtime_identity(descriptor))
        elif op == 'turn': await self.turn(incoming)
        elif op == 'observe': self.emit(self.store.observe(self.req))
        elif op == 'recover': await self.recover()
        else: await self.standalone_control()


class Emitter:
    def __init__(self, stream=None):
        self.stream = stream or sys.stdout
        self.broken = False

    def __call__(self, value):
        if self.broken: return
        raw = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False) + '\n'
        require(len(raw.encode('utf-8')) <= MAX_FRAME, 'OUTPUT_LIMIT')
        try:
            self.stream.write(raw); self.stream.flush()
        except (BrokenPipeError, OSError): self.broken = True  # viewer loss never means remote stop


async def frames(stream):
    # A daemon reader, NOT the event loop's default executor: a pipe still open
    # after the terminal receipt must not hold asyncio.run shutdown forever.
    loop = asyncio.get_running_loop(); queue = asyncio.Queue(maxsize=16)
    stopped = threading.Event(); pending = []
    def reader():
        try:
            while not stopped.is_set():
                raw = stream.readline(MAX_FRAME + 1)
                future = asyncio.run_coroutine_threadsafe(queue.put(raw), loop)
                pending[:] = [future]
                future.result()
                if not raw: return
        except Exception:
            if not stopped.is_set():
                with contextlib.suppress(RuntimeError):
                    loop.call_soon_threadsafe(lambda: queue.put_nowait(b''))
    thread = threading.Thread(target=reader, name='native-stdin', daemon=True); thread.start()
    try:
        while True:
            raw = await queue.get()
            if not raw: return
            require(raw.endswith(b'\n'), 'INVALID_FRAME')
            yield parse_json(raw)
    finally:
        stopped.set()
        for future in pending: future.cancel()


async def run_cli(stream=None, emit=None, connection=real_connection, store=None):
    incoming = frames(stream or sys.stdin.buffer); emit = emit or Emitter()
    try:
        first = validate_request(await anext(incoming))
        target = target_spec(first['targetId'])
        worker = Worker(first, store or Store(target['profileId'], target_id=first['targetId']), emit, connection)
        await worker.execute(incoming)
    except StopAsyncIteration:
        return 0
    except Refusal as error:
        emit({'v': 2, 'type': 'error', 'code': error.code}); return 1
    except Exception:
        emit({'v': 2, 'type': 'error', 'code': 'OPERATION_UNCONFIRMED'}); return 1
    finally:
        await incoming.aclose()
    return 0


if __name__ == '__main__':
    logging.disable(logging.CRITICAL)
    raise SystemExit(asyncio.run(run_cli()))

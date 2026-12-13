#!/usr/bin/env python3
"""THROWAWAY #1685: periodic reconciliation using learn.py, no hooks or service install."""
import argparse
import datetime
import fcntl
import json
import os
import plistlib
from pathlib import Path
import signal
import shutil
import subprocess
import sys
import time

from learn import STATE, write

CONTROL = STATE / 'continuous.json'
RUN = STATE / 'continuous-run.json'
HERE = Path(__file__).resolve().parent
LABEL = 'com.patchy.personal-brain-prototype-1685'
STARTUP = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')


def read(path):
    return json.loads(path.read_text()) if path.exists() else {}


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def alive(pid):
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def terminate(worker):
    # Worker and its app-server/analyzer share a dedicated process group.
    try:
        os.killpg(worker.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        worker.wait(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(worker.pid, signal.SIGKILL)
        worker.wait()


def serve():
    with (STATE / 'continuous-worker.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # The controller owns process creation; no unrelated process ids are signaled.
        stopped = False
        def stop(_signal, _frame):
            nonlocal stopped
            stopped = True
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        state = {'pid': os.getpid(), 'started': now(), 'phase': 'catching up'}
        write(RUN, state)
        due = 0
        while not stopped:
            control = read(CONTROL)
            mode = control.get('mode', 'stopped')
            if mode == 'stopped':
                break
            if mode == 'paused':
                state.update(phase='paused', acknowledged=control.get('generation'))
                write(RUN, state)
                due = 0
                time.sleep(.2)
                continue
            if time.monotonic() < due:
                time.sleep(.2)
                continue
            state.update(phase='catching up', attempt=now(), acknowledged=control.get('generation'))
            write(RUN, state)
            # A private bounded log, replaced per attempt; raw transcripts never printed by importer.
            with (STATE / 'continuous.log').open('w') as log:
                worker = subprocess.Popen([sys.executable, str(HERE / 'learn.py'), '--max-batches', '1'],
                    stdout=log, stderr=log, start_new_session=True,
                    env={**os.environ, 'PERSONAL_BRAIN_SUPERVISOR': str(os.getpid())})
                deadline = time.monotonic() + control['timeout']
                interrupted = False
                while worker.poll() is None:
                    latest = read(CONTROL)
                    if stopped or latest.get('mode') != 'running' or time.monotonic() >= deadline:
                        interrupted = True
                        terminate(worker)
                        break
                    time.sleep(.2)
            latest = read(CONTROL)
            if interrupted:
                if stopped or latest.get('mode') == 'stopped':
                    break
                state.update(phase='paused' if latest.get('mode') == 'paused' else 'failed',
                             error=None if latest.get('mode') == 'paused' else 'Attempt timed out; retry scheduled',
                             acknowledged=latest.get('generation'))
            elif worker.returncode:
                state.update(phase='failed', error='Import failed; private continuous.log has details; retry scheduled')
            else:
                coverage = read(STATE / 'coverage.json')
                pending = coverage.get('pendingEvents', 0)
                state.update(phase='catching up' if pending or coverage.get('unavailable') else 'current',
                             error=None, reconciled=now())
            write(RUN, state)
            # Poll again immediately for backlog; otherwise periodic, also after failures.
            due = time.monotonic() + (0 if state['phase'] == 'catching up' else control['interval'])
        state.update(phase='stopped', stopped=now(), acknowledged=read(CONTROL).get('generation'))
        write(RUN, state)


def status():
    run, control = read(RUN), read(CONTROL)
    running = alive(run.get('pid')) and run.get('phase') != 'stopped'
    phase = run.get('phase', 'stopped')
    if not running and control.get('mode') in ('running', 'paused'):
        phase = 'failed'
    coverage = read(STATE / 'coverage.json')
    pending = read(STATE / 'pending.json')
    return {'phase': phase, 'processRunning': running, 'requested': control.get('mode', 'stopped'),
            'intervalSeconds': control.get('interval'), 'lastReconciliation': run.get('reconciled'),
            'lastSuccessfulCloudUpdate': read(STATE / 'state.json').get('lastCloudUpdate'),
            'pendingEventsAtLastScan': coverage.get('pendingEvents'),
            'preparedEvents': len(pending.get('events', [])), 'error': run.get('error'),
            'cadence': 'Full history scan each interval plus analysis/delivery time; backlog runs immediately.',
            'startup': 'Mac login restart enabled' if STARTUP.exists() else 'No login hooks installed; run install for login restart.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['start', 'status', 'pause', 'resume', 'stop', 'remove', 'install', '_serve'])
    parser.add_argument('--interval', type=float, default=60)
    parser.add_argument('--timeout', type=float, default=900)
    args = parser.parse_args()
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    STATE.chmod(0o700)
    if args.command == '_serve':
        serve()
        return
    if args.command == 'install':
        if sys.platform != 'darwin':
            raise RuntimeError('Login startup is supported only on this Mac prototype')
        subprocess.run([sys.executable, str(Path(__file__).resolve()), 'stop'], check=True,
                       stdout=subprocess.DEVNULL)
        STARTUP.parent.mkdir(parents=True, exist_ok=True)
        runtime = STATE / 'continuous-runtime'
        runtime.mkdir(exist_ok=True)
        for name in ('continuous.py', 'learn.py'):
            source = HERE / name
            target = runtime / name
            if source.resolve() != target.resolve():
                shutil.copyfile(source, target)
                target.chmod(0o600)
        spec = {'Label': LABEL, 'ProgramArguments': [sys.executable, str(runtime / 'continuous.py'), '_serve'],
                'RunAtLoad': True, 'KeepAlive': {'SuccessfulExit': False},
                'ThrottleInterval': 10, 'StandardOutPath': str(STATE / 'continuous-supervisor.log'),
                'StandardErrorPath': str(STATE / 'continuous-supervisor.log')}
        STARTUP.write_bytes(plistlib.dumps(spec))
        STARTUP.chmod(0o600)
        control = read(CONTROL)
        control['mode'] = 'running'
        write(CONTROL, control)
        subprocess.run(['launchctl', 'bootout', 'gui/' + str(os.getuid()) + '/' + LABEL],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(['launchctl', 'bootstrap', 'gui/' + str(os.getuid()), str(STARTUP)], check=True)
        deadline = time.monotonic() + 10
        while not status()['processRunning'] and time.monotonic() < deadline:
            time.sleep(.1)
        print(json.dumps({'installed': str(STARTUP), 'status': status()}))
        return
    if args.command == 'status':
        print(json.dumps(status()))
        return
    if args.interval < 1 or args.timeout < 1:
        parser.error('interval and timeout must be positive seconds (at least 1)')
    with (STATE / 'continuous-control.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        control, run = read(CONTROL), read(RUN)
        generation = control.get('generation', 0) + 1
        mode = {'start': 'running', 'resume': 'running', 'pause': 'paused',
                'stop': 'stopped', 'remove': 'stopped'}[args.command]
        control.update(mode=mode, generation=generation)
        control.setdefault('interval', args.interval)
        control.setdefault('timeout', args.timeout)
        write(CONTROL, control)
        running = alive(run.get('pid')) and run.get('phase') != 'stopped'
        if mode in ('running', 'paused') and not running:
            with (STATE / 'continuous-supervisor.log').open('w') as log:
                subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '_serve'],
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        # Pause/stop only return after the worker and its children have stopped.
        deadline = time.monotonic() + 15
        while running or mode in ('running', 'paused'):
            run = read(RUN)
            if run.get('acknowledged') == generation:
                break
            if time.monotonic() > deadline:
                raise RuntimeError('Control not acknowledged; inspect status; pause/stop is not confirmed')
            time.sleep(.1)
        if args.command == 'remove':
            # No hooks/launch agents are installed. Keep checkpoints and suppression identities.
            if STARTUP.exists():
                subprocess.run(['launchctl', 'bootout', 'gui/' + str(os.getuid()) + '/' + LABEL],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                STARTUP.unlink()
            shutil.rmtree(STATE / 'continuous-runtime', ignore_errors=True)
            CONTROL.unlink(missing_ok=True)
        print(json.dumps(status()))


if __name__ == '__main__':
    main()

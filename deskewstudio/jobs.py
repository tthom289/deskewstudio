#!/usr/bin/env python3
"""
Minimal background job runner for long pipeline runs.

A half-merge over a full bag takes minutes, which is far too long to hold a HTTP
request open. Jobs run on a daemon thread; the browser polls for progress and can
request cancellation. Single-user local server, so a dict plus a lock is enough —
no queue, no broker.
"""

import threading
import traceback
import uuid


class JobCancelled(Exception):
    """Raised inside a pipeline when its job has been cancelled."""


class Job:
    """One unit of background work plus the progress it has reported."""

    def __init__(self, name):
        self.id      = uuid.uuid4().hex[:12]
        self.name    = name
        self.status  = 'running'      # running | done | error | cancelled
        self.stage   = ''
        self.current = 0
        self.total   = 0
        self.message = ''
        self.log     = []
        self.result  = None
        self.error   = None
        self.cancel_event = threading.Event()

    # ── Called from the worker thread ──────────────────────────────
    def progress(self, stage=None, current=None, total=None, message=None):
        if stage   is not None: self.stage   = stage
        if current is not None: self.current = current
        if total   is not None: self.total   = total
        if message is not None:
            self.message = message
            self.log.append(message)
            del self.log[:-200]   # cap memory on chatty jobs

    def cancelled(self):
        return self.cancel_event.is_set()

    # ── Called from the request thread ─────────────────────────────
    def snapshot(self):
        """JSON-safe view of current state. `result` is only included once done."""
        d = {
            'job_id':  self.id,
            'name':    self.name,
            'status':  self.status,
            'stage':   self.stage,
            'current': self.current,
            'total':   self.total,
            'message': self.message,
            'log':     self.log[-12:],
        }
        if self.status == 'done':
            d['result'] = self.result
        elif self.status == 'error':
            d['error'] = self.error
        return d


class JobRunner:
    """Registry of jobs. Only one may run at a time."""

    def __init__(self):
        self._jobs = {}
        self._lock = threading.Lock()

    def active(self):
        with self._lock:
            for job in self._jobs.values():
                if job.status == 'running':
                    return job
        return None

    def start(self, name, fn):
        """Run fn(job) on a daemon thread. Returns the Job, or raises if one is live."""
        if self.active() is not None:
            raise RuntimeError('A job is already running')

        job = Job(name)

        def _run():
            try:
                job.result = fn(job)
                # fn returning normally after a cancel request still counts as cancelled
                job.status = 'cancelled' if job.cancelled() else 'done'
            except JobCancelled:
                job.status  = 'cancelled'
                job.message = 'Cancelled'
            except Exception as e:
                traceback.print_exc()
                job.status = 'error'
                job.error  = str(e)

        with self._lock:
            self._jobs[job.id] = job
            # Keep the registry from growing without bound across a long session
            if len(self._jobs) > 20:
                for jid in [j for j, v in self._jobs.items()
                            if v.status != 'running'][:-10]:
                    self._jobs.pop(jid, None)

        threading.Thread(target=_run, name=f'job-{job.id}', daemon=True).start()
        return job

    def get(self, job_id):
        with self._lock:
            return self._jobs.get(job_id)

    def cancel(self, job_id):
        job = self.get(job_id)
        if job is None:
            return False
        job.cancel_event.set()
        job.progress(message='Cancelling…')
        return True


# Module-level runner shared by the server
runner = JobRunner()

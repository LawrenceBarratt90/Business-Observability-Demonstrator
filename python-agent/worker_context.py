from contextvars import ContextVar

current_worker_context = ContextVar('bizobs_worker_execution', default=None)
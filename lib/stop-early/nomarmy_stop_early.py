"""Ends a pytest run at the first real test failure (lib/stop-early.mjs).

nomArmy's revert check and planted mistakes ask one question: does any test
fail on what the code does? One such failure answers it. pytest's own -x would
also stop at a failure that only says the code is gone (an ImportError after a
new file was reverted), which answers nothing, so those are passed over and
the run goes on exactly as it would without this plugin.
"""
import os

MISSING_CODE = [line for line in os.environ.get("NOMARMY_MISSING_CODE", "").split("\n") if line]
MARKER = "nomArmy: stopping after the first real test failure"


def _is_real(report):
    # Exact type: pytest-subtests and the like report parts of a test.
    if type(report).__name__ != "TestReport" or report.when != "call" or not report.failed:
        return False
    crash = getattr(report.longrepr, "reprcrash", None)
    if crash is None or not MISSING_CODE:
        return False
    errors = [str(crash.message)]
    errors += [line for line in report.longreprtext.splitlines() if line.startswith("E ")]
    text = "\n".join(errors)
    return not any(word in text for word in MISSING_CODE)


class _StopEarly:
    def __init__(self, config):
        self.config = config
        self.session = None

    def pytest_sessionstart(self, session):
        self.session = session

    def pytest_runtest_logreport(self, report):
        if not _is_real(report):
            return
        # pytest-xdist's scheduler has its own stop flag, the one --maxfail sets.
        scheduler = self.config.pluginmanager.getplugin("dsession")
        if scheduler is not None and hasattr(scheduler, "shouldstop"):
            scheduler.shouldstop = MARKER
        elif self.session is not None:
            self.session.shouldfail = MARKER


def pytest_configure(config):
    # An xdist worker process only runs tests; the main process decides.
    if not hasattr(config, "workerinput"):
        config.pluginmanager.register(_StopEarly(config), "nomarmy-stop-early")

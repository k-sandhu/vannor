"""Case lifecycle as an explicit state machine (Module D workflow).

Status graph (transitions are the only legal moves):

    open ──start_review──> in_review ──escalate──> escalated
      │                        │                       │
      ├──escalate─────────────┤                       │
      ├──confirm──────────────┼──confirm──────────────┤──> confirmed
      └──clear────────────────┼──clear────────────────┤──> cleared
                              reopen <─────────────────┘ (also from confirmed/cleared)

The route layer maps a requested *target status* onto the event below, validates
it against the current state, and enforces the **maker-checker** rule:
``confirmed`` and ``cleared`` (the dispositions) require a manager. Reopening a
disposed case (``confirmed``/``cleared`` -> ``open``) also requires a manager.
"""

from __future__ import annotations

from statemachine import StateMachine, State
from statemachine.exceptions import TransitionNotAllowed

# Target status -> the event that reaches it.
STATUS_EVENT = {
    "in_review": "start_review",
    "escalated": "escalate",
    "confirmed": "confirm",
    "cleared": "clear",
    "open": "reopen",
}

# Dispositions that close a case require a manager (manager_l2 / admin).
MANAGER_ONLY_TARGETS = {"confirmed", "cleared"}
MANAGER_ONLY_REOPEN_SOURCES = {"confirmed", "cleared"}

ALL_STATUSES = ["open", "in_review", "escalated", "confirmed", "cleared"]

# Statuses in which a case is still being worked. A case in a DISPOSED status
# (confirmed/cleared) is a closed record: entity-idempotency must not match it —
# a fresh hit on the same entity opens a NEW case (issue #14).
ACTIVE_STATUSES = ("open", "in_review", "escalated")


class CaseWorkflow(StateMachine):
    open = State(initial=True)
    in_review = State()
    escalated = State()
    confirmed = State()
    cleared = State()

    start_review = open.to(in_review) | escalated.to(in_review)
    escalate = open.to(escalated) | in_review.to(escalated)
    confirm = open.to(confirmed) | in_review.to(confirmed) | escalated.to(confirmed)
    clear = open.to(cleared) | in_review.to(cleared) | escalated.to(cleared)
    reopen = (
        confirmed.to(open)
        | cleared.to(open)
        | escalated.to(open)
        | in_review.to(open)
    )


class InvalidTransition(ValueError):
    """Raised when a target status isn't reachable from the current status."""


def allowed_targets(current: str) -> list[str]:
    """Target statuses reachable from ``current`` (excludes itself)."""
    machine = CaseWorkflow(start_value=current)
    reachable_events = {e.id for e in machine.allowed_events}
    return [
        status
        for status, event in STATUS_EVENT.items()
        if event in reachable_events
    ]


def next_status(current: str, target: str) -> str:
    """Validate and apply a transition; returns the resulting status.

    Raises ``InvalidTransition`` if ``target`` is unknown or unreachable from
    ``current``.
    """
    event = STATUS_EVENT.get(target)
    if event is None:
        raise InvalidTransition(f"unknown target status: {target}")
    machine = CaseWorkflow(start_value=current)
    try:
        machine.send(event)
    except TransitionNotAllowed as exc:
        raise InvalidTransition(
            f"cannot move from {current} to {target}"
        ) from exc
    return machine.current_state_value


def requires_manager(current: str, target: str) -> bool:
    return target in MANAGER_ONLY_TARGETS or (
        target == "open" and current in MANAGER_ONLY_REOPEN_SOURCES
    )

"""APIRouter modules.

The gateway started life with every route in ``app/main.py``; new feature
surfaces land here as ``APIRouter`` modules instead, included from ``main.py``.
This keeps ``main.py`` from growing without bound (audit finding 5.1) and gives
each surface its own test seam.
"""

"""Pure CSV parsing + per-row validation for watchlist bulk import.

No DB or storage here — just bytes in, normalized rows + per-row errors out, so
this is trivially unit-testable. Duplicate detection (which needs the DB) is the
repository's job; this module handles structure and field validation only.

CSV contract (header row required, columns case-insensitive):
    name (required), schema, birthDate, nationality, idNumber, passportNumber,
    registrationNumber, address, aliases, topics, notes, id
`aliases` and `topics` are ';'-separated.
"""

from __future__ import annotations

import csv
import io
from dataclasses import dataclass, field

VALID_SCHEMAS = {"Person", "Company", "Organization"}

# Map a few header spellings to canonical field names.
_HEADER_MAP = {
    "name": "name",
    "fullname": "name",
    "full name": "name",
    "schema": "schema",
    "type": "schema",
    "birthdate": "birth_date",
    "birth date": "birth_date",
    "dob": "birth_date",
    "nationality": "nationality",
    "country": "nationality",
    "idnumber": "id_number",
    "id number": "id_number",
    "national id": "id_number",
    "nationalid": "id_number",
    "passportnumber": "passport_number",
    "passport number": "passport_number",
    "passport": "passport_number",
    "registrationnumber": "registration_number",
    "registration number": "registration_number",
    "registration": "registration_number",
    "reg no": "registration_number",
    "address": "address",
    "aliases": "aliases",
    "alias": "aliases",
    "aka": "aliases",
    "topics": "topics",
    "notes": "notes",
    "id": "id",
}

CSV_TEMPLATE = (
    "name,schema,birthDate,nationality,idNumber,passportNumber,registrationNumber,address,aliases,topics,notes\n"
    "Jane Doe,Person,1980-01-01,us,19800101123,A1234567,,12 Market St; Metro City,Jane D;J Doe,sanction,Example entry\n"
)


@dataclass
class ParsedRow:
    row: int  # 1-based data row number (excludes header)
    ok: bool
    errors: list[str] = field(default_factory=list)
    entry: dict | None = None  # normalized entry when ok


@dataclass
class ParseOutcome:
    rows: list[ParsedRow]
    header_error: str | None = None

    @property
    def valid(self) -> list[ParsedRow]:
        return [r for r in self.rows if r.ok]

    @property
    def total(self) -> int:
        return len(self.rows)


def _split_list(value: str) -> list[str]:
    return [p.strip() for p in (value or "").split(";") if p.strip()]


def _normalize_headers(fieldnames: list[str] | None) -> dict[str, str]:
    """Map raw header → canonical field name (best effort, case-insensitive)."""
    mapping: dict[str, str] = {}
    for raw in fieldnames or []:
        key = (raw or "").strip().lower()
        if key in _HEADER_MAP:
            mapping[raw] = _HEADER_MAP[key]
    return mapping


def parse_csv(data: bytes) -> ParseOutcome:
    """Parse + validate CSV bytes into normalized rows with per-row errors."""
    try:
        text = data.decode("utf-8-sig")  # tolerate a BOM from Excel exports
    except UnicodeDecodeError:
        return ParseOutcome(rows=[], header_error="file is not valid UTF-8 text")

    reader = csv.DictReader(io.StringIO(text))
    header_map = _normalize_headers(reader.fieldnames)
    if "name" not in header_map.values():
        return ParseOutcome(rows=[], header_error="CSV must have a 'name' column")

    rows: list[ParsedRow] = []
    for i, raw in enumerate(reader, start=1):
        fields: dict[str, str] = {}
        for raw_key, canon in header_map.items():
            fields[canon] = (raw.get(raw_key) or "").strip()

        errors: list[str] = []
        name = fields.get("name", "")
        if not name:
            errors.append("name is required")

        schema = fields.get("schema") or "Person"
        if schema not in VALID_SCHEMAS:
            errors.append(f"unknown schema '{schema}' (expected Person/Company/Organization)")

        if errors:
            rows.append(ParsedRow(row=i, ok=False, errors=errors))
            continue

        entry = {
            "id": fields.get("id") or None,
            "schema": schema,
            "name": name,
            "aliases": _split_list(fields.get("aliases", "")),
            "birth_date": fields.get("birth_date") or None,
            "nationality": fields.get("nationality") or None,
            "id_number": fields.get("id_number") or None,
            "passport_number": fields.get("passport_number") or None,
            "registration_number": fields.get("registration_number") or None,
            "address": fields.get("address") or None,
            "topics": _split_list(fields.get("topics", "")) or ["sanction"],
            "notes": fields.get("notes") or None,
        }
        rows.append(ParsedRow(row=i, ok=True, entry=entry))

    return ParseOutcome(rows=rows)

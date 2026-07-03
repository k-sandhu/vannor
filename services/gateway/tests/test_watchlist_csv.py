"""Pure unit tests for watchlist CSV parsing/validation (no DB, no storage)."""

from app import watchlist_csv as wc


def test_header_aliasing_and_semicolon_lists():
    data = (
        b"Full Name,Type,DOB,Country,AKA,Topics,Notes\n"
        b"John Doe,Person,1980,us,Johnny;JD,sanction;role.pep,a note\n"
    )
    out = wc.parse_csv(data)
    assert out.header_error is None
    assert out.total == 1
    r = out.rows[0]
    assert r.ok
    assert r.entry["name"] == "John Doe"
    assert r.entry["schema"] == "Person"
    assert r.entry["birth_date"] == "1980"
    assert r.entry["nationality"] == "us"
    assert r.entry["aliases"] == ["Johnny", "JD"]
    assert r.entry["topics"] == ["sanction", "role.pep"]


def test_topics_default_to_sanction_when_empty():
    out = wc.parse_csv(b"name\nJane Roe\n")
    assert out.rows[0].entry["topics"] == ["sanction"]


def test_identifier_columns_parse_with_header_aliases():
    data = (
        b"name,National ID,Passport,Registration Number,Address\n"
        b"Jane Doe,19800101123,A1234567,REG-7,12 River St\n"
    )
    out = wc.parse_csv(data)
    r = out.rows[0]
    assert r.ok
    assert r.entry["id_number"] == "19800101123"
    assert r.entry["passport_number"] == "A1234567"
    assert r.entry["registration_number"] == "REG-7"
    assert r.entry["address"] == "12 River St"


def test_identifier_columns_default_to_none():
    out = wc.parse_csv(b"name\nJane Roe\n")
    e = out.rows[0].entry
    assert e["id_number"] is None
    assert e["passport_number"] is None
    assert e["registration_number"] is None
    assert e["address"] is None


def test_template_round_trips_through_the_parser():
    out = wc.parse_csv(wc.CSV_TEMPLATE.encode("utf-8"))
    assert out.header_error is None
    assert out.rows[0].ok
    assert out.rows[0].entry["id_number"] == "19800101123"


def test_blank_schema_defaults_to_person():
    out = wc.parse_csv(b"name,schema\nX,\n")
    assert out.rows[0].ok
    assert out.rows[0].entry["schema"] == "Person"


def test_bom_is_tolerated():
    data = "﻿name,schema\nJohn,Person\n".encode("utf-8")
    out = wc.parse_csv(data)
    assert out.header_error is None
    assert out.rows[0].ok


def test_missing_name_column_is_header_error():
    out = wc.parse_csv(b"foo,bar\n1,2\n")
    assert out.header_error is not None
    assert out.rows == []


def test_blank_name_row_rejected():
    out = wc.parse_csv(b"name,schema\n,Person\n")
    assert out.total == 1
    assert not out.rows[0].ok
    assert any("name" in e for e in out.rows[0].errors)


def test_unknown_schema_rejected():
    out = wc.parse_csv(b"name,schema\nX,Spaceship\n")
    assert not out.rows[0].ok
    assert any("schema" in e for e in out.rows[0].errors)


def test_id_passes_through():
    out = wc.parse_csv(b"id,name\nbl-9,X\n")
    assert out.rows[0].entry["id"] == "bl-9"


def test_idless_row_has_none_id():
    out = wc.parse_csv(b"name\nNoId\n")
    assert out.rows[0].entry["id"] is None


def test_invalid_utf8_is_header_error():
    out = wc.parse_csv(b"\xff\xfe\x00not utf8")
    assert out.header_error is not None


def test_template_parses_clean():
    out = wc.parse_csv(wc.CSV_TEMPLATE.encode("utf-8"))
    assert out.header_error is None
    assert out.total >= 1
    assert all(r.ok for r in out.rows)


def test_outcome_valid_property_counts_only_ok_rows():
    out = wc.parse_csv(b"name,schema\nGood,Person\n,Person\nBad,Nope\n")
    assert out.total == 3
    assert len(out.valid) == 1

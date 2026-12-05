import io
import os
import re
import sys
import zipfile
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "base.designcraft"
EXPECTED = {"titulo", "titulo2", "sumario", "cuerpo", "cuerpo2", "foto1", "pie1", "pie2", "antetitulo", "foto2"}

needs_cli = pytest.mark.skipif(
    not (FIXTURE.exists() and Path(eng.DC_BIN).exists()), reason="designcraft-cli o fixture no disponibles"
)


@needs_cli
def test_convert_keeps_script_labels(tmp_path):
    out = tmp_path / "out.idml"
    warnings = eng.convert_designcraft_to_idml(FIXTURE, out)
    assert isinstance(warnings, list)
    _, labels, _ = eng._idml_story_info(out)  # solo TextFrames
    assert {"titulo", "cuerpo", "pie1"} <= set(labels.values())
    with zipfile.ZipFile(out) as z:
        xml = "".join(z.read(n).decode() for n in z.namelist() if n.startswith("Spreads/"))
        found = set(re.findall(r'<KeyValuePair Key="Label" Value="([^"]*)"', xml))
        assert EXPECTED <= found  # incluye los marcos de imagen (foto1, foto2)
        assert z.testzip() is None
        assert "designmap.xml" in z.namelist()


def test_convert_rejects_non_zip(tmp_path):
    bad = tmp_path / "x.designcraft"
    bad.write_bytes(b"no soy un zip")
    with pytest.raises(eng.DesignCraftError):
        eng.convert_designcraft_to_idml(bad, tmp_path / "o.idml")


def test_convert_rejects_idml_zip(tmp_path):
    bad = tmp_path / "x.designcraft"
    with zipfile.ZipFile(bad, "w") as z:
        z.writestr("mimetype", "application/vnd.adobe.indesign-idml-package")
    with pytest.raises(eng.DesignCraftError):
        eng.convert_designcraft_to_idml(bad, tmp_path / "o.idml")


def test_inject_labels_handles_selfclosing_and_existing_properties(tmp_path):
    p = tmp_path / "a.idml"
    xml = ('<Spread><TextFrame Self="u1a" X="1"><Properties><PathGeometry/></Properties></TextFrame>'
           '<Rectangle Self="u2b" Y="2"/><Oval Self="u3c"><Foo/></Oval></Spread>')
    with zipfile.ZipFile(p, "w") as z:
        z.writestr("Spreads/Spread_u1.xml", xml)
    n = eng._inject_labels(p, {26: "titulo", 43: 'a"b', 60: "x"})
    assert n == 3
    out = zipfile.ZipFile(p).read("Spreads/Spread_u1.xml").decode()
    import xml.etree.ElementTree as ET
    root = ET.fromstring(out)
    vals = [e.get("Value") for e in root.iter("KeyValuePair")]
    assert vals == ["titulo", 'a"b', "x"]


@needs_cli
def test_convert_endpoint():
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    r = c.post("/convert", files={"file": ("base.designcraft", FIXTURE.read_bytes())})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/vnd.adobe.indesign-idml-package")
    assert r.headers["x-convert-warnings"] == "[]"
    assert zipfile.ZipFile(io.BytesIO(r.content)).namelist()[0] == "mimetype"

    r = c.post("/convert", files={"file": ("a.idml", b"x")})
    assert r.status_code == 422
    r = c.post("/convert", files={"file": ("a.designcraft", b"x")})
    assert r.status_code == 422

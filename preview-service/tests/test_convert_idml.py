import os
import sys
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
CASES = {"2.idml": ROOT / "2.idml", "4.idml": ROOT / "4.idml", "15.idml": FIX / "15.idml"}


@pytest.mark.skipif(not Path(eng.DC_BIN).exists(), reason="designcraft-cli no disponible")
@pytest.mark.parametrize("name", list(CASES))
def test_idml_labels_survive_conversion(name, tmp_path):
    src = CASES[name]
    if not src.exists():
        pytest.skip(f"{name} no disponible")
    expected = {i["label"] for i in eng._idml_labeled_items(src)}
    assert expected
    dst = tmp_path / "out.designcraft"
    warnings = eng.convert_idml_to_designcraft(src, dst)
    assert dst.exists()
    assert not [w for w in warnings if "etiqueta de script" in w], warnings
    for label in expected:
        res, _ = eng._run_cli(dst, [("object.findByLabel", {"label": label})])
        assert res and res[0].get("ids"), f"{name}: etiqueta {label} no recuperada"


def test_one_dc_object_per_label():
    items = [{"spread": 0, "label": "A", "bounds": [0, 0, 10, 10]},
             {"spread": 0, "label": "B", "bounds": [0, 0, 10, 10]}]
    dc = [{"spread": 0, "id": 1, "bounds": [0, 0, 10, 10]}]
    assigned, missing = eng._match_labels(items, dc)
    assert len(assigned) == 1 and len(missing) == 1


def test_rejects_non_zip(tmp_path):
    bad = tmp_path / "x.idml"
    bad.write_bytes(b"nope")
    with pytest.raises(eng.DesignCraftError):
        eng.convert_idml_to_designcraft(bad, tmp_path / "o.designcraft")


# ---------- exportación a Drive: IDML ajustado -> .designcraft ----------
import re  # noqa: E402
import shutil  # noqa: E402
import zipfile  # noqa: E402

import copyfit  # noqa: E402

COPYFIT = FIX / "copyfit.idml"
T1 = "Stories/Story_u10.xml"


def _story_lines(path, label_ids=None):
    """(líneas, caracteres sobrantes) de cada historia con texto, vía story.get, en el orden de document.inspect."""
    res, _ = eng._run_cli(path, [("document.inspect", {})])
    stories = [s for s in (res[0].get("stories") or []) if s.get("chars", s.get("length", 1))]
    out = []
    for s in stories:
        r, _ = eng._run_cli(path, [("story.get", {"story": s["id"]})])
        out.append((r[0].get("lines"), r[0].get("oversetChars")))
    return out


@pytest.mark.skipif(not (COPYFIT.exists() and Path(eng.DC_BIN).exists()), reason="designcraft-cli o fixture no disponibles")
def test_fit_survives_conversion(tmp_path):
    """Tracking, escala y keep del ajuste llegan al .designcraft: mismas líneas y sobrante que en el IDML."""
    with zipfile.ZipFile(COPYFIT) as z:
        xml = z.read(T1).decode()
    n = len(re.findall(r"<ParagraphStyleRange\b", xml))
    fitted = copyfit.apply_fit(xml, {i: -15 for i in range(n)}, {i: 98 for i in range(n)}, {0: (False, 1, 1)})
    assert fitted != xml
    idml = tmp_path / "fit.idml"
    with zipfile.ZipFile(COPYFIT) as zi, zipfile.ZipFile(idml, "w", zipfile.ZIP_DEFLATED) as zo:
        for it in zi.infolist():
            zo.writestr(it, fitted.encode() if it.filename == T1 else zi.read(it.filename))
    plain = tmp_path / "plain.idml"
    shutil.copy(COPYFIT, plain)
    dst, dst_plain = tmp_path / "fit.designcraft", tmp_path / "plain.designcraft"
    eng.convert_idml_to_designcraft(idml, dst)
    eng.convert_idml_to_designcraft(plain, dst_plain)
    before, after = _story_lines(idml), _story_lines(dst)
    assert before and before == after
    # el ajuste cambia la composición respecto del IDML sin ajustar (no es un no-op) y el .designcraft la conserva
    assert _story_lines(plain) == _story_lines(dst_plain)
    assert after != _story_lines(dst_plain)


@pytest.mark.skipif(not (FIX / "15.idml").exists() or not Path(eng.DC_BIN).exists(), reason="designcraft-cli o fixture no disponibles")
def test_images_are_linked_relative_to_designcraft(tmp_path):
    """Con las fotos junto al .designcraft de salida el vínculo queda relativo (`FOTO1.jpg`); sin ellas el marco queda sin foto."""
    src = FIX / "15.idml"
    rel = tmp_path / "rel.idml"
    with zipfile.ZipFile(src) as zi, zipfile.ZipFile(rel, "w", zipfile.ZIP_DEFLATED) as zo:
        for it in zi.infolist():
            d = zi.read(it.filename)
            if it.filename.startswith("Spreads/"):
                d = re.sub(rb'LinkResourceURI="[^"]*/(FOTO\d\.jpg)"', rb'LinkResourceURI="file:\1"', d)
            zo.writestr(it, d)
    out = tmp_path / "out"
    out.mkdir()
    from PIL import Image
    Image.new("RGB", (120, 80), (200, 30, 30)).save(out / "FOTO1.jpg")
    eng.convert_idml_to_designcraft(rel, out / "o.designcraft", [out / "FOTO1.jpg"])
    eng.convert_idml_to_designcraft(rel, tmp_path / "sin.designcraft")

    def assets(p):
        import json
        return json.loads(zipfile.ZipFile(p).read("document.json"))["assets"]
    con = {a["name"]: a for a in assets(out / "o.designcraft").values()}
    sin = {a["name"]: a for a in assets(tmp_path / "sin.designcraft").values()}
    assert con["FOTO1.jpg"].get("linkRelative") == "FOTO1.jpg" and con["FOTO1.jpg"]["pixels"] == [120, 80]
    assert "linkRelative" not in sin["FOTO1.jpg"]

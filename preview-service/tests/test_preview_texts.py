import json
import os
import sys
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402

IDML = ROOT.parent / "4.idml"

needs_cli = pytest.mark.skipif(
    not (IDML.exists() and Path(eng.DC_BIN).exists()),
    reason="designcraft-cli o 4.idml no disponibles",
)


def test_norm_label():
    assert eng.norm_label(" texto 2 ") == "TEXTO2"
    assert eng.norm_label(None) == ""


def test_text_commands_maps_labels_and_warns():
    warnings = []
    got = {7: {"text": "añoñ"}}
    cmds = eng._text_commands({"u1": "TEXTO2", "u2": "OTRA"}, {"u1": 7}, got,
                              {"texto 2": "a\r\nb", "NOEXISTE": "x"}, warnings)
    assert cmds == [("story.replaceRange", {"story": 7, "start": 0, "end": 6, "text": "a\nb"})]
    assert any("NOEXISTE" in w for w in warnings)


@needs_cli
def test_analyze_applies_texts(tmp_path):
    base = eng.analyze(IDML, [], "template", out_dir=tmp_path / "a")
    f0 = next(f for f in base["frames"] if f["label"] == "TEXTO2")
    r = eng.analyze(IDML, [], "template", out_dir=tmp_path / "b", texts={"texto2": "Hola\nmundo"})
    f1 = next(f for f in r["frames"] if f["label"] == "TEXTO2")
    assert f1["chars"] == len("Hola\nmundo") and f1["words"] == 2
    assert f1["capacityChars"] == pytest.approx(f0["capacityChars"], rel=0.1)
    assert f1["status"] == "underfill"
    # sin texto para otras etiquetas: no se tocan
    others0 = {f["label"]: f["chars"] for f in base["frames"] if f["label"] != "TEXTO2"}
    others1 = {f["label"]: f["chars"] for f in r["frames"] if f["label"] != "TEXTO2"}
    assert others0 == others1
    # texto enorme -> desborde real
    big = eng.analyze(IDML, [], "template", out_dir=tmp_path / "c", texts={"TEXTO2": "palabra " * 2000})
    assert next(f for f in big["frames"] if f["label"] == "TEXTO2")["status"] == "overflow"


@needs_cli
def test_preview_texts_endpoint(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(IDML, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "template"})
    assert first.status_code == 200, first.text
    jid = first.json()["jobId"]

    r = c.post("/preview-texts", data={"job_id": jid, "texts": json.dumps({"TEXTO2": "Hola mundo"}), "mode": "template"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["jobId"] != jid
    f = next(f for f in body["frames"] if f["label"] == "TEXTO2")
    assert f["chars"] == 10
    assert c.get("/" + body["pages"][0]["png"]).status_code == 200

    # job inexistente y sin archivo -> 410; con archivo funciona
    assert c.post("/preview-texts", data={"job_id": "0" * 32, "texts": "{}"}).status_code == 410
    with open(IDML, "rb") as fh:
        ok = c.post("/preview-texts", files={"file": ("a.idml", fh)},
                    data={"job_id": "0" * 32, "texts": json.dumps({"TEXTO2": "x"}), "mode": "template"})
    assert ok.status_code == 200, ok.text
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "[1]"}).status_code == 422
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "no-json"}).status_code == 422


@needs_cli
def test_analyze_returns_labeled_image_frames(tmp_path):
    r = eng.analyze(IDML, [], "template", out_dir=tmp_path / "a")
    imgs = {i["label"]: i for i in r["images"]}
    assert {"FOTO1", "FOTO2"} <= set(imgs)
    for i in imgs.values():
        x0, y0, x1, y1 = i["bounds"]
        assert i["page"] == 0 and x1 > x0 and y1 > y0

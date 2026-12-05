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

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

REPO = ROOT.parent
REF_WAV = REPO / "mvp-echo-toolbar" / "test" / "fixtures" / "wine-ref" / "ref.wav"
REF_TXT = REPO / "mvp-echo-toolbar" / "test" / "fixtures" / "wine-ref" / "ref.txt"
REGISTRY = REPO / "mvp-echo-toolbar" / "app" / "stt" / "model-registry.json"
MODEL_CACHE = ROOT / ".cache" / "models"

"""Reference dump. usage: python3 -I dump_ref.py <model dir> <out dir> <name>=<wav> ...
Writes <name>.features.f32 (T x 128 raw fp32), <name>.tokens.json, <name>.hyp.txt. Prints counts and timings only."""
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import fm_reference as R
model_dir, out = sys.argv[1], sys.argv[2]
m = R.Model(model_dir, threads=4)
ORIG = m.greedy_tdt
for arg in sys.argv[3:]:
    name, wav = arg.split("=", 1)
    a = R.load_audio(wav, 16000)
    if len(a) > 40 * 16000:
        pieces = m.split_long(a)
        json.dump([len(p) for p in pieces], open(os.path.join(out, name + ".pieces.json"), "w"))
    f, mask = R.log_mel(a if len(a) <= 40*16000 else m.split_long(a)[0], m.cfg, m.filters)
    f[0].astype("<f4").tofile(os.path.join(out, name + ".features.f32"))
    t = time.perf_counter()
    cnt = {}
    orig = ORIG
    def spy(enc, n):
        toks = orig(enc, n); cnt.setdefault("t", []).append(toks); return toks
    m.greedy_tdt = spy
    text = m.transcribe(a)
    dt = time.perf_counter() - t
    open(os.path.join(out, name + ".hyp.txt"), "w", encoding="utf-8").write(text)
    json.dump(cnt["t"], open(os.path.join(out, name + ".tokens.json"), "w"))
    print(json.dumps({"name": name, "audio_s": round(len(a)/16000,2), "feat_shape": list(f.shape), "words": len(text.split()), "tokens": sum(len(x) for x in cnt["t"]), "run_s": round(dt,2)}))

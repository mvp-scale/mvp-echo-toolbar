"""Convert a NeMo-style transducer export (encoder + decoder_joint) into the sherpa-onnx layout.

Input folder (the public Phonon files):  encoder-model.onnx (+ encoder-model.onnx.data), decoder_joint-model.onnx, vocab.txt
Output folder:                           encoder.onnx (+ the same .data file), decoder.onnx, joiner.onnx, tokens.txt

Ported from the probe scripts in research/phonon-split/ (split-nemo-decoder-joint.py cuts the LSTM output; the
second script adds the encoder metadata). The big encoder is loaded with load_external_data=False and only its
metadata is edited, because protobuf cannot save a 2.4 GB model whole. Its .data file is moved, not copied.

CLI: python -m tools.split_decoder_joint <src_dir> <out_dir>
"""
from __future__ import annotations

import os
import shutil
import sys

import onnx
from onnx import TensorProto, helper, utils

ENCODER_SRC, DJ_SRC, VOCAB_SRC = "encoder-model.onnx", "decoder_joint-model.onnx", "vocab.txt"
DEFAULT_META = {"normalize_type": "per_feature", "pred_rnn_layers": "2", "pred_hidden": "640",
                "subsampling_factor": "8", "feat_dim": "128", "model_type": "EncDecRNNTBPEModel", "version": "2",
                "url": "converted on the server (nvidia parakeet tdt layout; sherpa reads the word tdt here)", "comment": "split from the NeMo decoder_joint layout"}


def _find_dec_tensor(graph) -> str:
    """The decoder output that feeds the joint: the Squeeze after the last LSTM."""
    lstms = [n for n in graph.node if n.op_type == "LSTM"]
    if not lstms:
        raise ValueError("no LSTM found: this is not a NeMo decoder_joint graph")
    y = lstms[-1].output[0]
    for n in graph.node:
        if n.op_type == "Squeeze" and n.input[0] == y:
            return n.output[0]
    return y


def split_decoder_joint(dj_path: str, out_dir: str) -> None:
    dj = onnx.shape_inference.infer_shapes(onnx.load(dj_path))
    dec_t = _find_dec_tensor(dj.graph)
    hidden = 640
    ex = utils.Extractor(dj)
    dec = ex.extract_model(["targets", "target_length", "input_states_1", "input_states_2"],
                           [dec_t, "prednet_lengths", "output_states_1", "output_states_2"])
    dec.graph.node.append(helper.make_node("Transpose", [dec_t], ["decoder_out"], perm=[1, 2, 0]))  # [U,N,H] -> [N,H,U]
    o0 = dec.graph.output[0]
    dec.graph.output.remove(o0)
    dec.graph.output.insert(0, helper.make_tensor_value_info("decoder_out", TensorProto.FLOAT, ["N", hidden, "U"]))
    onnx.checker.check_model(dec)
    onnx.save(dec, os.path.join(out_dir, "decoder.onnx"))
    j = ex.extract_model(["encoder_outputs", dec_t], ["outputs"])
    gi = [i for i in j.graph.input if i.name == dec_t][0]
    j.graph.input.remove(gi)
    j.graph.input.append(helper.make_tensor_value_info("decoder_outputs", TensorProto.FLOAT, ["N", hidden, "U"]))
    j.graph.node.insert(0, helper.make_node("Transpose", ["decoder_outputs"], [dec_t], perm=[2, 0, 1]))  # [N,H,U] -> [U,N,H]
    onnx.checker.check_model(j)
    onnx.save(j, os.path.join(out_dir, "joiner.onnx"))


def add_encoder_metadata(src_model: str, dst_model: str, vocab_size: int) -> None:
    """Copy the graph file (not the weights) and add sherpa's metadata. The external-data names stay valid."""
    enc = onnx.load(src_model, load_external_data=False)
    del enc.metadata_props[:]
    meta = dict(DEFAULT_META, vocab_size=str(vocab_size))
    for k, v in meta.items():
        enc.metadata_props.add(key=k, value=v)
    onnx.save(enc, dst_model)  # tensors keep their external-data location, so nothing big is written


def split(src_dir: str, out_dir: str) -> list[str]:
    os.makedirs(out_dir, exist_ok=True)
    split_decoder_joint(os.path.join(src_dir, DJ_SRC), out_dir)
    vocab = os.path.join(src_dir, VOCAB_SRC)
    with open(vocab, encoding="utf-8") as f:
        n_tokens = sum(1 for line in f if line.strip())
    add_encoder_metadata(os.path.join(src_dir, ENCODER_SRC), os.path.join(out_dir, "encoder.onnx"), n_tokens - 1)
    data = os.path.join(src_dir, ENCODER_SRC + ".data")
    if os.path.exists(data):
        shutil.move(data, os.path.join(out_dir, ENCODER_SRC + ".data"))   # same folder tree: a rename, not a 2.4 GB copy
    shutil.copyfile(vocab, os.path.join(out_dir, "tokens.txt"))
    return sorted(os.listdir(out_dir))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: python -m tools.split_decoder_joint <src_dir> <out_dir>")
    print("ok", split(sys.argv[1], sys.argv[2]))

# Probe: split a NeMo-exported decoder_joint (LSTM prednet + joint) into sherpa decoder.onnx / joiner.onnx.
# usage: python -I split-nemo-decoder-joint.py <decoder_joint.onnx> <out_dir>
import sys, os, onnx
from onnx import helper, TensorProto, utils
src, out = sys.argv[1:3]
os.makedirs(out, exist_ok=True)
DEC = '/decoder/dec_rnn/lstm/Squeeze_1_output_0'  # [U, N, 640]
dj = onnx.shape_inference.infer_shapes(onnx.load(src))
ex = utils.Extractor(dj)
dec = ex.extract_model(['targets', 'target_length', 'input_states_1', 'input_states_2'], [DEC, 'prednet_lengths', 'output_states_1', 'output_states_2'])
dec.graph.node.append(helper.make_node('Transpose', [DEC], ['decoder_out'], perm=[1, 2, 0]))  # -> [N, 640, U]
o0 = dec.graph.output[0]; dec.graph.output.remove(o0)
dec.graph.output.insert(0, helper.make_tensor_value_info('decoder_out', TensorProto.FLOAT, ['N', 640, 'U']))
onnx.checker.check_model(dec); onnx.save(dec, os.path.join(out, 'decoder.onnx'))
j = ex.extract_model(['encoder_outputs', DEC], ['outputs'])
gi = [i for i in j.graph.input if i.name == DEC][0]; j.graph.input.remove(gi)
j.graph.input.append(helper.make_tensor_value_info('decoder_outputs', TensorProto.FLOAT, ['N', 640, 'U']))
j.graph.node.insert(0, helper.make_node('Transpose', ['decoder_outputs'], [DEC], perm=[2, 0, 1]))  # -> [U, N, 640]
onnx.checker.check_model(j); onnx.save(j, os.path.join(out, 'joiner.onnx'))
print('ok', sorted(os.listdir(out)))

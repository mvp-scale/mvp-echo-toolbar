# Probe: onnx-asr TDT (encoder-model + decoder_joint-model) -> sherpa-onnx nemo_transducer (encoder/decoder/joiner + metadata).
# usage: python -I split.py <src_dir> <out_dir> <dec_out_tensor> <joint_dec_in_tensor>
import sys, os, onnx
from onnx import helper, TensorProto, utils
src, out, dec_out, joint_in = sys.argv[1:5]
os.makedirs(out, exist_ok=True)
dj = onnx.load(os.path.join(src, 'decoder_joint-model.onnx'))
# decoder: targets,target_length,states -> [N,640,1], lengths, states
ex = utils.Extractor(dj)
dec = ex.extract_model(['targets', 'target_length', 'input_states_1', 'input_states_2'], [dec_out, 'prednet_lengths', 'output_states_1', 'output_states_2'])
dec.graph.node.append(helper.make_node('Unsqueeze', [dec_out, 'ax2'], ['decoder_out']))
dec.graph.initializer.append(helper.make_tensor('ax2', TensorProto.INT64, [1], [2]))
o0 = dec.graph.output[0]; dec.graph.output.remove(o0)
dec.graph.output.insert(0, helper.make_tensor_value_info('decoder_out', TensorProto.FLOAT, ['N', 640, 1]))
onnx.checker.check_model(dec); onnx.save(dec, os.path.join(out, 'decoder.onnx'))
# joiner: encoder_outputs [N,1024,1], decoder_outputs [N,640,1] -> [N,1,1,V]
j = ex.extract_model(['encoder_outputs', joint_in], ['outputs'])
gi = [i for i in j.graph.input if i.name == joint_in][0]; j.graph.input.remove(gi)
j.graph.input.append(helper.make_tensor_value_info('decoder_outputs', TensorProto.FLOAT, ['N', 640, 1]))
j.graph.node.insert(0, helper.make_node('Transpose', ['decoder_outputs'], [joint_in], perm=[0, 2, 1]))
onnx.checker.check_model(j); onnx.save(j, os.path.join(out, 'joiner.onnx'))
# encoder: same graph + sherpa metadata
enc = onnx.load(os.path.join(src, 'encoder-model.onnx'))
meta = {'vocab_size': '8192', 'normalize_type': 'per_feature', 'pred_rnn_layers': '2', 'pred_hidden': '640',
        'subsampling_factor': '8', 'feat_dim': '128', 'model_type': 'EncDecRNNTBPEModel', 'version': '2',
        'url': 'probe (tdt)', 'comment': 'split from onnx-asr layout by a probe'}
del enc.metadata_props[:]
for k, v in meta.items(): enc.metadata_props.add(key=k, value=v)
onnx.save(enc, os.path.join(out, 'encoder.onnx'))
print('ok', [f for f in os.listdir(out)])

openecg-codec.onnx

The "codec_v7" model from OpenECG (https://github.com/vitaldb/openecg, Apache-2.0,
see OPENECG-LICENSE.txt), exported from the PyTorch checkpoint to ONNX with the
argmax of each head folded in. Input "x": one 10 s window at 500 Hz (5000 samples),
rank-normalised to [-1, 1]. Outputs, 5000 uint8 class ids each:
  labels  frame head   0 other, 1 P, 2 QRS, 3 T, 4 paced QRS
  beats   beat head    0 none, 1 sinus, 2 ventricular, 3 paced, 4 fusion, 5 unknown
  rhythm  rhythm head  0 sinus, 1 AV block, 2 paced, 3 AF, 4 bundle branch block, 5 ventricular
No other changes were made to the weights.

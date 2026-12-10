# Template 02: Behavioral Cloning on Colab T4 (`02_bc_colab`)

Imitation-learning starter template that trains a compact 7-bit control policy from demonstration trajectories and exports a verified `submission.zip`.

## Contents

- `requirements.txt` — Python dependencies (`torch>=2.2`, `numpy>=1.26`, `onnx>=1.16`, `onnxruntime>=1.18`).
- `sampler.mjs` — Deterministic 32-float (`128 B`) feature extractor (9-ray lidar fan, 3 lookahead heightfield probes, course-nearest projection, kinematics, drift/nitro/mini-boost/Exceed state).
- `bc_train_and_export.py` — Standalone PyTorch trainer + ONNX Opset 17 exporter + optional INT8 dynamic quantization + static cap checks (`<= 150M MACs`, `<= 64 MB`, `h_state <= 64 KB`) + `manifest.json` emitter.
- `colab_quickstart.ipynb` — Ready-to-run Colab T4 Jupyter Notebook.

## Quick Run

```sh
pip install -r arena/starter-kit/02_bc_colab/requirements.txt

python3 arena/starter-kit/02_bc_colab/bc_train_and_export.py \
  --synthetic-demo \
  --out /tmp/submission_bc \
  --kart-id demo_kart \
  --engine rekart_phys

node arena/cli/rekart-arena.mjs verify /tmp/submission_bc
```

"""Writes Tiny.mlpackage (an ML Program like Parakeet's Core ML models: fp16, iOS 17 ops) and
expected.txt, the output the app should see for its fixed input."""
import sys

import coremltools as ct
import numpy as np
from coremltools.converters.mil import Builder as mb
from coremltools.converters.mil.mil import types

out = sys.argv[1]
rng = np.random.RandomState(0)
w1 = (rng.randn(64, 64) * 0.1).astype(np.float32)
w2 = (rng.randn(16, 64) * 0.1).astype(np.float32)
gamma = np.ones(64, dtype=np.float32)
beta = np.zeros(64, dtype=np.float32)


@mb.program(input_specs=[mb.TensorSpec(shape=(1, 64), dtype=types.fp32)], opset_version=ct.target.iOS17)
def prog(x):
    h = mb.linear(x=x, weight=w1)
    h = mb.layer_norm(x=h, axes=[-1], gamma=gamma, beta=beta, epsilon=1e-5)
    h = mb.silu(x=h)
    h = mb.linear(x=h, weight=w2)
    h = mb.softmax(x=h, axis=-1)
    weights = np.arange(16, dtype=np.float32).reshape(1, 16)
    h = mb.mul(x=h, y=weights)
    return mb.reduce_sum(x=h, axes=[1], keep_dims=False, name="out")


model = ct.convert(
    prog,
    convert_to="mlprogram",
    minimum_deployment_target=ct.target.iOS17,
    compute_precision=ct.precision.FLOAT16,
)
model.save(f"{out}/Tiny.mlpackage")

x = (np.arange(64) % 7 / 7).astype(np.float32).reshape(1, 64)
h = x @ w1.T
h = (h - h.mean(-1, keepdims=True)) / np.sqrt(h.var(-1, keepdims=True) + 1e-5)
h = h / (1 + np.exp(-h))
h = h @ w2.T
h = np.exp(h - h.max(-1, keepdims=True))
h = h / h.sum(-1, keepdims=True)
expected = float((h * np.arange(16)).sum())
with open(f"{out}/expected.txt", "w") as f:
    f.write(f"{expected:.4f}\n")
print("expected", expected)

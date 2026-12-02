# Bundled Markdown parser

`voice_profile.py` imports the wheels directly from this directory. Keep them with the copied skill. The wheels are unchanged PyPI release files.

| Wheel | SHA-256 | Upstream source | Licenses |
|---|---|---|---|
| [markdown-it-py 4.0.0](https://pypi.org/project/markdown-it-py/4.0.0/#files) | `87327c59b172c5011896038353a81343b6754500a08cd7a4973bb48c6d578147` | [v4.0.0](https://github.com/executablebooks/markdown-it-py/tree/c62983f1554124391b47170180e6c62df4d476ca) | [markdown-it-py](markdown-it-py-LICENSE.txt), [markdown-it](markdown-it-py-LICENSE.markdown-it.txt) |
| [mdurl 0.1.2](https://pypi.org/project/mdurl/0.1.2/#files) | `84008a41e51615a49fc9966191ff91509e3c40b939176e643fd50a5c2196b8f8` | [0.1.2](https://github.com/executablebooks/mdurl/tree/596bf1c8752de45fa576a52c315d6d8cc5bb1a4e) | [mdurl](mdurl-LICENSE.txt) |

Both wheel digests match the PyPI release metadata. All 75 package files and the three license texts match the PyPI source distributions and the pinned upstream trees byte for byte. The PyPI Integrity API returned HTTP 404 for both releases' wheels and source distributions.

For profile metadata, the editor uses the installed npm [`yaml`](https://www.npmjs.com/package/yaml) dependency through Node.js. The dependency is distributed under the ISC license. Its `LICENSE` file is included in the npm installation at `node_modules/yaml/LICENSE` relative to the project when npm hoists the dependency.

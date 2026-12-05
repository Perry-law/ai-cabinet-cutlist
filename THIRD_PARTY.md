# Third-party dependencies

This repository contains source and synthetic examples. Install JavaScript dependencies with the committed pnpm lockfile. License terms for installed packages are distributed in the respective packages.

| Direct runtime dependency | License declared by the package |
| --- | --- |
| jsbarcode | MIT |
| qrcode | MIT |
| zod | MIT |
| three | MIT |

The optional CAD reader uses the Python dependencies declared in `tools/cad_import/requirements.txt`, including ezdxf and OpenSKP. Use their upstream packages and license notices. The source candidate does not bundle an interpreter, compiled wheels, or third-party application binaries.

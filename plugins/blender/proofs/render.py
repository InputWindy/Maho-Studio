"""Reopen one self-contained project and measure its ordered camera proofs."""

import hashlib
import json
import sys
from pathlib import Path

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "revision" / "scripts"))
from revision import render, require, store, validate_project


def run(out):
    validate_project()
    request = json.loads((out / "request.json").read_text(encoding="utf-8"))
    scene = bpy.context.scene
    cameras = []
    for name in request["cameras"]:
        camera = scene.objects.get(name)
        require(camera and camera.type == "CAMERA", f"missing camera: {name}")
        cameras.append(camera)
    report = render(out, request, cameras)
    for index, frame in enumerate(report["frames"], 1):
        path = out / f"{index:02d}.png"
        require(not path.exists() and not path.is_symlink(), "proof already exists")
        (out / frame["file"]).rename(path)
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        frame.update(file=path.name, bytes=path.stat().st_size, sha256="sha256:" + digest)
    return dict(**report, blenderVersion=bpy.app.version_string, engine=scene.render.engine,
                compositor=scene.use_nodes and scene.render.use_compositing)


if __name__ == "__main__":
    output = Path(sys.argv[sys.argv.index("--") + 1]).resolve(strict=True)
    try:
        store(output / "frames.json", run(output))
    except Exception as exc:
        store(output / "error.json", {"message": (str(exc) or type(exc).__name__).splitlines()[0][:240]})
        raise

"""Run with the bundled interpreter. Use only disposable profiles and local test data."""

import io
import json
import os
import sys
import tempfile
from pathlib import Path
from uuid import uuid4


def check_science() -> bytes:
    """Exercise extension modules and the plotting backend, including Windows on Arm."""
    import matplotlib
    import numpy as np
    from ase import Atoms
    from scipy.spatial.distance import pdist

    matplotlib.use("Agg")
    from matplotlib import pyplot

    atoms = Atoms("H2", positions=[[0, 0, 0], [0, 0, 0.74]])
    assert np.allclose(pdist(atoms.positions), [0.74])
    figure, axis = pyplot.subplots(figsize=(2.5, 2), layout="constrained")
    axis.plot([0, 1], [0.75, 0.74])
    axis.set(xlabel="Step", ylabel="Distance (Å)", title="Fixture")
    image = io.BytesIO()
    figure.savefig(image, format="png", dpi=300)
    pyplot.close(figure)
    assert image.getvalue().startswith(b"\x89PNG")
    return image.getvalue()


def check_project(folder: Path) -> None:
    import httpx
    from chemistry_agent.api import create_app
    from chemistry_agent.projects.files import _inspect
    from chemistry_agent.projects.library import _copy, _source
    from fastapi.testclient import TestClient

    from chemistry_agent import __version__
    from chemistry_agent.desktop import workspace_settings

    def offline(_: httpx.Request) -> httpx.Response:
        raise AssertionError("Unexpected provider call")

    root = folder / "研究 数据"
    root.mkdir()
    content = {
        "进展.md": "Local result ΔE\n".encode(),
        "结果 1.csv": b"step,energy_eV\n1,-2.0\n",
        "测试.png": check_science(),
        "sample.xyz": b"2\nmolecule\nH 0 0 0\nH 0 0 0.74\n",
    }
    for name, data in content.items():
        (root / name).write_bytes(data)

    settings = workspace_settings(folder / "Chem Code" / "Workspace", 17895)
    request = {
        "name": "测试项目",
        "directory": str(root),
        "coordinated": True,
        "request_id": str(uuid4()),
    }
    for launch in (1, 2):
        app = create_app(settings, transport=httpx.MockTransport(offline))
        with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 5001)) as client:
            assert client.get("/health").json()["version"] == __version__
            catalog = client.get("/api/hosting/agents/local-builtin/models")
            assert catalog.status_code == 200 and catalog.json()["configured"] is False
            assert not catalog.json()["models"]
            assert 'id="new-project"' in client.get("/").text
            tools = {item["function"]["name"] for item in client.get("/tools").json()}
            assert "import_structure" in tools
            assert tools.isdisjoint({"molecular_properties", "molecular_similarity"})
            if launch == 1:
                created = client.post("/api/projects", json=request)
                assert created.status_code == 201, created.text
                project = created.json()
                assert project["lead_id"]
            session = client.get("/sessions/" + project["lead_id"])
            assert session.status_code == 200, session.text
            listing = client.get(f"/api/projects/{project['id']}/space/directory")
            assert listing.status_code == 200, listing.text
            page = listing.json()
            assert page["available"] and {i["name"] for i in page["items"]} == set(content), page
            for item in page["items"]:
                preview = client.get(item["url"])
                assert preview.status_code == 200, (preview.status_code, preview.text[:100])
                assert preview.content == content[item["name"]]
            assert client.get(f"/api/projects/{project['id']}/space").status_code == 200
            if launch == 1:
                prior = next(row["url"] for row in page["items"] if row["name"] == "进展.md")
                content["进展.md"] += b"Updated report\n"
                (root / "进展.md").write_bytes(content["进展.md"])
                assert client.get(prior).status_code == 409

    params = {"root": str(root), "path": "", "action": "list", "offset": 0, "limit": 10}
    assert len(_inspect(params)["entries"]) == len(content)
    result = _inspect({**params, "action": "read", "path": "进展.md", "length": 100})
    assert result["size"] == len(content["进展.md"])
    item = {"id": str(uuid4()), "name": "结果.csv", "size": 3, "sha256": None}
    (root / item["id"]).write_bytes(b"a,b")
    with _source(root, item, None) as stream:
        copied = _copy(stream, folder / "workspaces", project["lead_id"], item)
    target = folder / "workspaces" / project["lead_id"] / copied["relative_path"]
    assert target.read_bytes() == b"a,b"


def main() -> None:
    scratch = os.getenv("RUNNER_TEMP") if os.name == "nt" else None
    with tempfile.TemporaryDirectory(prefix="chem-smoke-", dir=scratch) as temporary:
        folder = Path(temporary).resolve()
        for key in ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"):
            os.environ[key] = str(folder)
        os.environ["MPLCONFIGDIR"] = str(folder / "matplotlib")
        check_project(folder)
    print(json.dumps({"desktop": "ok", "python": sys.version, "platform": sys.platform}))


if __name__ == "__main__":
    main()

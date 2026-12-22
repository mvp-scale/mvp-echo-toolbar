"""Entry point: `python -m echo_server` starts the server, `--print-config` shows the settings."""
from __future__ import annotations

import logging
import sys

from .config import Config
from .types import ModelError

EXIT_CUDA_REFUSED = 3


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    try:
        cfg = Config.from_env()
    except ModelError as e:
        print(f"config error: {e}", file=sys.stderr)
        return 2
    if "--print-config" in argv:
        print(cfg.to_json())
        return 0

    import uvicorn
    from .app import create_app

    logging.basicConfig(level=cfg.log_level.upper(), format="%(asctime)s %(levelname)s %(message)s")
    app = create_app(cfg)
    server = uvicorn.Server(uvicorn.Config(app, host=cfg.host, port=cfg.port, log_level=cfg.log_level))
    app.state.on_refuse = lambda: setattr(server, "should_exit", True)
    keys_mode = app.state.keys.mode
    logging.getLogger("echo_server").info(
        "starting: model=%s variant=%s provider=%s keys=%s port=%d",
        cfg.model, cfg.variant or "default", cfg.provider, keys_mode.upper(), cfg.port)
    server.run()
    if app.state.refused:
        print("exiting: cuda was asked for but is not available (see the log above)", file=sys.stderr)
        return EXIT_CUDA_REFUSED
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

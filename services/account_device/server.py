from __future__ import annotations

import argparse
from wsgiref.simple_server import make_server

from services.account_device.service import (
    AccountDeviceApi,
    AccountDeviceService,
    HmacDevelopmentSignatureVerifier,
    SQLiteAccountDeviceStore,
)


def create_app(db_path: str, dev_hmac_secret: str) -> AccountDeviceApi:
    store = SQLiteAccountDeviceStore(db_path=db_path)
    verifier = HmacDevelopmentSignatureVerifier(dev_hmac_secret)
    service = AccountDeviceService(store=store, verifier=verifier)
    return AccountDeviceApi(service)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run local VenCord account/device API skeleton")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host")
    parser.add_argument("--port", type=int, default=8080, help="Bind port")
    parser.add_argument("--db-path", default="./vencord-dev.sqlite3", help="SQLite file path")
    parser.add_argument(
        "--dev-hmac-secret",
        default="dev-secret",
        help="Development HMAC secret for device enrollment signatures",
    )
    args = parser.parse_args()

    app = create_app(db_path=args.db_path, dev_hmac_secret=args.dev_hmac_secret)
    with make_server(args.host, args.port, app) as server:
        print(
            f"VenCord Account/Device API listening on http://{args.host}:{args.port} "
            f"(db={args.db_path})"
        )
        server.serve_forever()


if __name__ == "__main__":
    main()

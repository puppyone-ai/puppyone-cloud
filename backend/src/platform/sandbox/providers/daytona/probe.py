"""Read-only Windows snapshot discovery. Never starts a VM."""

import json
import os
import sys


def main() -> int:
    if len(sys.argv) != 1:
        print("No command line arguments allowed", file=sys.stderr)
        return 2
    key = os.environ.get("DAYTONA_API_KEY", "").strip()
    if not key:
        print("DAYTONA_API_KEY is required", file=sys.stderr)
        return 2
    from .client import DaytonaClient, DaytonaError

    try:
        with DaytonaClient(api_key=key) as client:
            result = client.probe_windows()
    except DaytonaError as exc:
        print(f"Daytona discovery failed (status: {exc.status_code})", file=sys.stderr)
        return 1
    except ValueError:
        print("Invalid Daytona configuration or response", file=sys.stderr)
        return 2
    print(json.dumps({"discovery": result, "allocation_verified": False}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

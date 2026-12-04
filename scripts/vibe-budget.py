"""Read the monthly Vibe Code allowance through Vibe's own credential stack.

Prints exactly one line of JSON to stdout and nothing else. The sign-in
token never leaves Vibe's own credential stack (keyring / OIDC marker);
only the resulting billing numbers cross the process boundary.

The reader is deliberately dumb on purpose: it reuses the same path the
Vibe app server itself takes (config orchestrator -> platform credential
provider -> /v1/billing/*), so whatever works for Vibe's own footer works
here. Every failure is reported as JSON with an "error" field so the
caller can show it verbatim instead of parsing tracebacks.
"""
import asyncio
import json
import sys
import warnings

warnings.filterwarnings("ignore")


def emit(payload: dict) -> None:
    print(json.dumps(payload))


async def main() -> int:
    from vibe.core.paths import bootstrap_vibe_home
    from vibe.core.config.harness_files import init_harness_files_manager
    from vibe.core.config.default_orchestrator import build_default_orchestrator
    from vibe.core.platform_auth import PlatformCredentialTarget
    from vibe.core.platform_auth._credentials_port import PlatformCredentialRequired
    from vibe.core.platform_auth._mistral import default_platform_credentials
    from vibe.app_server._billing import HttpBillingGateway
    from vibe.core.config import load_dotenv_values

    bootstrap_vibe_home()
    # Load $VIBE_HOME/.env into the process environment before resolving the
    # credential, mirroring vibe/acp/entrypoint.py. Without it the reader only
    # sees os.environ and the system keyring, so a key stored in ~/.vibe/.env
    # (the headless/SSH default when the system keyring is locked) is missed
    # and the lookup reports "missing" even though `vibe-acp` itself works.
    load_dotenv_values()
    init_harness_files_manager("user", "project")
    orchestrator = await build_default_orchestrator()
    config = orchestrator.config

    provider = config.get_mistral_provider()
    if provider is None:
        emit({"error": "No Mistral provider configured in ~/.vibe/config.toml."})
        return 0

    env_var = provider.api_key_env_var or "MISTRAL_API_KEY"
    # The CLI's own choice: its OIDC sign-in when that is the active mechanism,
    # else the API key from Vibe's store (Vibe 3.2 dropped `cli_oidc=`).
    credentials = default_platform_credentials(env_var)
    target = PlatformCredentialTarget(base_url=provider.api_base)
    try:
        snapshot = await credentials.resolve(target)
    except Exception as exc:  # noqa: BLE001 - report and stop
        emit(
            {
                "error": (
                    f"Could not resolve a platform credential ({type(exc).__name__}). "
                    "Run `vibe --setup` to sign in."
                )
            }
        )
        return 0
    if isinstance(snapshot, PlatformCredentialRequired):
        emit(
            {
                "error": (
                    f"No usable credential: {snapshot.reason}. "
                    "Run `vibe --setup` to sign in."
                )
            }
        )
        return 0

    try:
        read = await HttpBillingGateway().read(
            api_base=provider.api_base, credentials=credentials, with_budget=True
        )
    except Exception as exc:  # noqa: BLE001 - network errors embed URLs; type name only
        emit(
            {
                "error": (
                    f"Failed to read the billing API ({type(exc).__name__}). "
                    "Check your network connection to the Mistral platform."
                )
            }
        )
        return 0

    out: dict = {}
    subscription = read.subscription
    if subscription is not None:
        out["plan"] = subscription.plan_name
        out["paygEnabled"] = subscription.vibe_payg_enabled

    budget = read.budget.vibe_budget if read.budget else None
    if budget is None:
        out["error"] = (
            "Budget not reported (self-hosted platform, or no "
            "see_org_inference_usage permission)."
        )
        emit(out)
        return 0

    out["usagePercent"] = budget.usage_percentage
    out["initialBudget"] = budget.initial_budget
    if budget.reset_at:
        out["resetAt"] = budget.reset_at
    if budget.payg_enabled is not None:
        out["budgetPaygEnabled"] = budget.payg_enabled
    emit(out)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except Exception as exc:  # noqa: BLE001 - last resort, keep the JSON contract
        # Type name only: exception messages can embed values (URLs, object
        # dumps) and this line ends up verbatim in the model-facing readout.
        emit(
            {
                "error": (
                    f"Unexpected failure while reading the Vibe budget "
                    f"({type(exc).__name__}). Reinstall or upgrade mistral-vibe "
                    "and try again."
                )
            }
        )
        sys.exit(0)

"""Service-only database commands for device inventory; no direct table grants."""

from src.infra.supabase.dependencies import get_supabase_client

# Every service-only RPC the hosts module may call. A name missing here fails
# closed at runtime, so tests pin this set against the migration and callers.
HOST_COMMANDS = frozenset({
    "host_client_register", "host_client_catalog", "host_client_key", "host_client_bind", "host_client_revoke",
    "host_device_revoke_access", "host_device_set_paused",
    "host_device_register", "host_device_refresh", "host_device_catalog", "host_device_revoke",
    "host_attachment_apply",
    "host_personal_home_register", "host_folder_register", "host_folder_update", "host_folder_remove", "host_challenge_issue",
    "host_challenge_consume", "host_connection_open", "host_connection_renew",
    "host_connection_close", "host_folder_admit", "host_file_event_record",
    "host_exec_open", "host_exec_renew", "host_exec_close", "host_device_key",
    "host_session_status_report", "host_session_status_snapshot", "host_session_statuses_list",
    "host_window_lease_renew", "host_window_lease_close",
    "host_caller_key", "host_caller_bind", "host_device_register_identity", "host_device_register_session", "host_session_admit",
    "host_chat_handoff",
    "host_chat_record_session_put", "host_chat_record_session_patch", "host_chat_record_events_append",
    "host_chat_record_session_get", "host_chat_record_events_after",
    "host_chat_record_sessions_list", "host_chat_record_provider_session",
    "host_chat_record_session_mark", "host_chat_record_session_purge",
    "host_enrollment_issue", "host_device_enroll",
    "host_guest_issue", "host_guest_enroll",
    "host_mobile_push_register", "host_mobile_push_claim", "host_mobile_push_destination", "host_mobile_push_finish",
})


class HostRepository:
    def __init__(self, client=None):
        self.client = client or get_supabase_client()

    def command(self, name: str, **params):
        if name not in HOST_COMMANDS:
            raise ValueError("Unknown host command")
        return self.client.rpc(name, params).execute().data

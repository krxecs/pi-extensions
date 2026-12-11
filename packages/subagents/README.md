# Pi RPC subagents

Direct child records are stored as versioned custom entries in the invoking Pi session. On extension restart, an active or stopping record is restored as `interrupted` with an `uncertain` outcome. A child is never started again automatically. Resume is refused unless its original profile, workspace, and Pi RPC session can be restored; the current transport cannot restore the ephemeral RPC session, so it reports that limitation explicitly.

Direct records expire seven days after their last state update. This TTL applies only to direct parent-session child records; it does not govern workflow journals. The extension may be configured with `directRecordTtlMs` to override the default duration. Records from another parent session are not visible or controllable.

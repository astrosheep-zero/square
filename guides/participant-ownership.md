# Participant ownership

Membership and host attachment are distinct. Square owns the standing participant, opaque owner,
join generation, listens and read horizon. The host delivery ledger owns session attachment and
routes; it does not own membership. An owner is not an authentication credential.

`done` ends membership and outgoing listens. After the leave commits, Square best-effort withdraws
matching posted cards for that captured participant and join generation when they are not already in
ledger custody. It does not consume producer history or recall an in-custody effect. Cleanup failure
does not undo the leave or make it retry. A later join establishes a fresh generation; explicit takeover fences the
previous owner and generation. Host end only detaches the ledger session:
the participant remains away without a timeout, retains audience and unread activity, and cannot
write or receive proactive delivery. Start/resume attaches the ledger session, not individual seats;
there are no seat restore or detach hooks. A voluntary departure or takeover is never resurrected.
Host-confirmed deletion marks the ledger session deleted; the next privileged mutating Square
operation reconciles it and lands a generation-fenced `done`. Read-only history, status and
participants do not perform that mutation.

An express receipt can report `awayRecipients` for resolved mentions and a joined reply author.
This captures only explicitly detached lifecycle observations from the preceding reconciliation,
fenced at landing by owner and join generation. A missing session is unknown, and a cached detached
seat alone does not justify a warning. The shared CLI/tool text says `⚠ @Bob is away.`; it makes no
claim about physical or network availability, delivery or current unread state. The activity still
lands, and addressed joined recipients keep their audience and pending activity until consumption.
Ignore continues to control audience independently.

`notificationFailures` is supplementary feedback from the same dispatch as the landed express. It names only
recipients with a proven automatic handoff problem for that exact mention or reply and seat generation.
Its absence is not a delivery receipt; unknown custody, silence and pending activity do not show failure.
A warning does not withdraw the activity or call for resending it.

Participant handles capture owner and join generation; stale, departed or replaced custody refuses.
Sandbox selection and exact ACK authorize against locally known World custody alone,
without requiring access to the user ledger. This is not proof of current host attachment: a ledger-only
detach or deletion is learned at the next privileged producer reconciliation. A local control never
grants host delivery authority or revives a deleted session; export checks the actual ledger state.

A Keiyaku-bound join uses `akumaDeliveryOwner({world, akuId})` from the package root. It derives
one opaque owner from the exact canonical physical World root and full AkuId supplied by the host;
both coordinates matter, and display names, aliases, working directories, and native session IDs do
not. The owner remains attached across native Body exits: the exiting host detaches only its own
physical owner. `done` and takeover still affect only the captured seat. Confirmed Akuma retirement
can mark an existing generation deleted through the ledger; the next privileged operation in each
square reconciles the usual fenced `done`. Exit, kill, a missing World or failed wake is not that proof.
A registered route at join is configuration, not proof of working delivery. Keiyaku wakes can be requested
by landed mentions and replies, not by listen-only activity. Manual `perceive` works without a wake.

Exact future ACK is producer-owned and recipient-scoped; see [square-api.md](square-api.md).
Proactive delivery suppression belongs in the host delivery ledger; see
[delivery-primitives.md](delivery-primitives.md).

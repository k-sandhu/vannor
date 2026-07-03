import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { roles, username } from "../auth";
import {
  createUser,
  listAdminEvents,
  listUsers,
  setUserEnabled,
  setUserRoles,
  type AdminEvent,
  type AdminUser,
  type AdminUserInput,
} from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { DataState } from "../components/DataState";
import { useToast } from "../components/Toast";
import {
  AgeBadge,
  Button,
  Card,
  Drawer,
  EmptyState,
  Field,
  SectionHeader,
  TableScroll,
  fieldClass,
} from "../components/ui";
import { IconPlus, IconShield, IconUsers } from "../components/icons";

/** Roles offered when onboarding/editing a person. `ingest` is deliberately
 *  absent — machine identities are service accounts in the realm import, not
 *  console users (ADR 0008). */
const HUMAN_ROLES = ["analyst_l1", "manager_l2", "auditor", "admin"] as const;

const EMPTY_FORM: AdminUserInput = {
  username: "",
  email: "",
  firstName: "",
  lastName: "",
  temporaryPassword: "",
  roles: ["analyst_l1"],
};

function RoleChecklist({
  value,
  onChange,
}: {
  value: string[];
  onChange: (roles: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="field">
      <span className="lbl">{t("userRolesLabel")}</span>
      {HUMAN_ROLES.map((r) => (
        <label key={r} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0" }}>
          <input
            type="checkbox"
            checked={value.includes(r)}
            onChange={(e) =>
              onChange(
                e.target.checked ? [...value, r] : value.filter((x) => x !== r),
              )
            }
          />
          <span style={{ fontSize: 13 }}>{t(`role_${r}`)}</span>
        </label>
      ))}
    </div>
  );
}

export function Users() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const isAdmin = roles().includes("admin");
  const me = username();

  const [users, setUsers] = useState<AdminUser[]>([]);
  const [events, setEvents] = useState<AdminEvent[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<AdminUserInput>(EMPTY_FORM);
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [editRoles, setEditRoles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    setError(null);
    try {
      const [u, ev] = await Promise.all([listUsers(query.trim()), listAdminEvents()]);
      setUsers(u);
      setEvents(ev);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load users");
    } finally {
      setLoading(false);
    }
  }, [isAdmin, query]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!isAdmin) {
    return (
      <div>
        <SectionHeader title={t("usersTitle")} subtitle={t("usersSubtitle")} />
        <EmptyState icon={<IconShield className="h-8 w-8" />} message={t("adminOnly")} />
      </div>
    );
  }

  async function toggleEnabled(u: AdminUser) {
    if (u.enabled) {
      const ok = await confirm({
        title: t("userDisable"),
        message: t("userDisableConfirm", { name: u.username }),
        confirmLabel: t("userDisable"),
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await setUserEnabled(u.id, !u.enabled);
      toast(t(u.enabled ? "userDisabledToast" : "userEnabledToast", { name: u.username }));
      void load();
    } catch (e) {
      toast(e instanceof Error ? e.message : t("loadError"), "error");
    }
  }

  async function submitOnboard() {
    setBusy(true);
    try {
      const created = await createUser({
        ...form,
        username: form.username.trim(),
        email: form.email?.trim() || undefined,
        firstName: form.firstName?.trim() || undefined,
        lastName: form.lastName?.trim() || undefined,
      });
      toast(t("userCreatedToast", { name: created.username }));
      setAdding(false);
      setForm(EMPTY_FORM);
      void load();
    } catch (e) {
      toast(e instanceof Error ? e.message : t("loadError"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function submitRoles() {
    if (!editing) return;
    setBusy(true);
    try {
      await setUserRoles(editing.id, editRoles);
      toast(t("userRolesSavedToast", { name: editing.username }));
      setEditing(null);
      void load();
    } catch (e) {
      toast(e instanceof Error ? e.message : t("loadError"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <SectionHeader
        title={t("usersTitle")}
        subtitle={t("usersSubtitle")}
        action={
          <Button variant="primary" onClick={() => setAdding(true)}>
            <IconPlus className="h-4 w-4" /> {t("userOnboard")}
          </Button>
        }
      />

      <div className="note blue" style={{ marginBottom: 16 }}>
        <IconShield />
        <span>{t("usersManagedNote")}</span>
      </div>

      <div className="filters">
        <input
          className={`${fieldClass} max-w-xs`}
          placeholder={t("userSearchPlaceholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label={t("search")}
        />
      </div>

      <div className="responsive-main-aside">
        <Card>
          <DataState loading={loading} error={error} onRetry={() => void load()}>
            {users.length === 0 ? (
              <div className="card-b">
                <EmptyState icon={<IconUsers className="h-8 w-8" />} message={t("usersEmpty")} />
              </div>
            ) : (
              <TableScroll>
                <table className="tbl">
                <thead>
                  <tr>
                    <th>{t("userColUser")}</th>
                    <th>{t("userColEmail")}</th>
                    <th>{t("userColRoles")}</th>
                    <th>{t("userColStatus")}</th>
                    <th>{t("userColCreated")}</th>
                    <th>{t("userColActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>
                          {u.username}
                          {u.username === me && (
                            <span className="muted" style={{ fontWeight: 400 }}>
                              {" "}
                              · {t("userItsYou")}
                            </span>
                          )}
                        </div>
                        {(u.firstName || u.lastName) && (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {[u.firstName, u.lastName].filter(Boolean).join(" ")}
                          </div>
                        )}
                      </td>
                      <td className="muted">{u.email || "—"}</td>
                      <td>
                        <span className="row wrap" style={{ gap: 4 }}>
                          {u.roles.length === 0 && "—"}
                          {u.roles.map((r) => (
                            <span key={r} className="pill gray" style={{ fontSize: 11 }}>
                              {t(`role_${r}`, r)}
                            </span>
                          ))}
                        </span>
                      </td>
                      <td>
                        <span className={`pill ${u.enabled ? "green" : "red"}`}>
                          {t(u.enabled ? "userStatusActive" : "userStatusDisabled")}
                        </span>
                      </td>
                      <td>{u.createdTs ? <AgeBadge ts={u.createdTs} /> : "—"}</td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          <Button
                            className="sm"
                            onClick={() => {
                              setEditing(u);
                              setEditRoles(u.roles);
                            }}
                          >
                            {t("userEditRoles")}
                          </Button>
                          {u.username !== me && (
                            <Button
                              className="sm"
                              variant={u.enabled ? "danger" : "success"}
                              onClick={() => void toggleEnabled(u)}
                            >
                              {t(u.enabled ? "userDisable" : "userEnable")}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </TableScroll>
            )}
          </DataState>
        </Card>

        {/* Immutable user-lifecycle audit trail, newest first. */}
        <Card>
          <div className="card-h">
            <IconShield />
            <div>
              <div className="ct">{t("adminActivityTitle")}</div>
            </div>
          </div>
          <div className="card-b">
            {events.length === 0 ? (
              <p className="muted" style={{ fontSize: 13 }}>
                {t("adminActivityEmpty")}
              </p>
            ) : (
              <ul className="kv-list" style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {events.slice(0, 12).map((ev) => (
                  <li key={ev.id} style={{ padding: "6px 0", fontSize: 13 }}>
                    <b>{ev.actor}</b> {t(`action_${ev.action}`, ev.action)}{" "}
                    <b>{ev.targetUsername}</b>{" "}
                    <span className="muted">
                      <AgeBadge ts={ev.ts} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      </div>

      {/* Onboard drawer */}
      {adding && (
        <Drawer
          title={t("userOnboardTitle")}
          onClose={() => setAdding(false)}
          footer={
            <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
              <Button onClick={() => setAdding(false)}>{t("cancel")}</Button>
              <Button
                variant="primary"
                disabled={busy || !form.username.trim() || form.temporaryPassword.length < 8}
                onClick={() => void submitOnboard()}
              >
                {t("userOnboard")}
              </Button>
            </div>
          }
        >
          <Field label={t("name")}>
            <div className="row" style={{ gap: 8 }}>
              <input
                className={fieldClass}
                value={form.firstName ?? ""}
                onChange={(e) => setForm({ ...form, firstName: e.target.value })}
                aria-label="First name"
              />
              <input
                className={fieldClass}
                value={form.lastName ?? ""}
                onChange={(e) => setForm({ ...form, lastName: e.target.value })}
                aria-label="Last name"
              />
            </div>
          </Field>
          <Field label={t("userColUser")}>
            <input
              className={fieldClass}
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
            />
          </Field>
          <Field label={t("userColEmail")}>
            <input
              type="email"
              className={fieldClass}
              value={form.email ?? ""}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
            />
          </Field>
          <Field label={t("userTempPassword")} hint={t("userTempPasswordHint")}>
            <input
              type="password"
              className={fieldClass}
              value={form.temporaryPassword}
              onChange={(e) => setForm({ ...form, temporaryPassword: e.target.value })}
              autoComplete="new-password"
            />
          </Field>
          <RoleChecklist value={form.roles} onChange={(r) => setForm({ ...form, roles: r })} />
        </Drawer>
      )}

      {/* Edit-roles drawer */}
      {editing && (
        <Drawer
          title={t("userEditRolesFor", { name: editing.username })}
          onClose={() => setEditing(null)}
          footer={
            <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
              <Button onClick={() => setEditing(null)}>{t("cancel")}</Button>
              <Button variant="primary" disabled={busy} onClick={() => void submitRoles()}>
                {t("save")}
              </Button>
            </div>
          }
        >
          <RoleChecklist value={editRoles} onChange={setEditRoles} />
        </Drawer>
      )}

      {confirmDialog}
    </div>
  );
}

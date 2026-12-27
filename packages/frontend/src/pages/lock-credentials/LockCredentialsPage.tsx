import type {
  LockCredentialsResponse,
  SanitizedLockCredential,
} from "@home-assistant-matter-hub/common";
import AddIcon from "@mui/icons-material/Add";
import DeleteIcon from "@mui/icons-material/Delete";
import EditIcon from "@mui/icons-material/Edit";
import LockIcon from "@mui/icons-material/Lock";
import SaveIcon from "@mui/icons-material/Save";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  deleteLockCredential,
  fetchLockCredentials,
  renameLockCredential,
  toggleLockCredentialEnabled,
  updateLockCredential,
} from "../../api/lock-credentials.ts";
import {
  EntityContext,
  entityLabel,
} from "../../components/endpoints/EndpointName.tsx";
import { EntityAutocomplete } from "../../components/entity-mapping/EntityAutocomplete.tsx";
import { ConfirmDialog } from "../../components/misc/ConfirmDialog.tsx";

interface CredentialDialogProps {
  open: boolean;
  onClose: () => void;
  onSave: (entityId: string, pinCode: string, name: string) => Promise<void>;
  initialEntityId?: string;
  initialName?: string;
  isEdit?: boolean;
  renameOnly?: boolean;
}

const CredentialDialog = ({
  open,
  onClose,
  onSave,
  initialEntityId = "",
  initialName = "",
  isEdit = false,
  renameOnly = false,
}: CredentialDialogProps) => {
  const { t } = useTranslation();
  const [entityId, setEntityId] = useState(initialEntityId);
  const [pinCode, setPinCode] = useState("");
  const [name, setName] = useState(initialName);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setEntityId(initialEntityId);
      setName(initialName);
      setPinCode("");
      setError("");
    }
  }, [open, initialEntityId, initialName]);

  const handleSave = async () => {
    if (!entityId.trim()) {
      setError(t("lockCredentials.entityRequired"));
      return;
    }
    if (!renameOnly && !pinCode) {
      setError(t("lockCredentials.pinRequired"));
      return;
    }
    // The length bounds follow the lock's mapping, the API checks them.
    if (!renameOnly && !/^\d+$/.test(pinCode)) {
      setError(t("lockCredentials.pinDigitsOnly"));
      return;
    }

    setSaving(true);
    try {
      await onSave(entityId.trim(), pinCode, name.trim());
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("lockCredentials.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        {renameOnly
          ? t("lockCredentials.renameCredential")
          : isEdit
            ? t("lockCredentials.editCredential")
            : t("lockCredentials.addCredential")}
      </DialogTitle>
      <DialogContent>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 2, mt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}
          {isEdit ? (
            <TextField
              label={t("lockCredentials.lockEntityId")}
              value={entityId}
              disabled
              fullWidth
              helperText={t("lockCredentials.lockEntityHelperText")}
            />
          ) : (
            <EntityAutocomplete
              value={entityId}
              onChange={setEntityId}
              label={t("lockCredentials.lockEntityId")}
              placeholder="lock.front_door"
              helperText={t("lockCredentials.lockEntityHelperText")}
              domain="lock"
              margin="none"
            />
          )}
          {!renameOnly && (
            <TextField
              label={t("lockCredentials.pinCode")}
              type="password"
              placeholder="1234"
              value={pinCode}
              onChange={(e) =>
                setPinCode(e.target.value.replace(/\D/g, "").slice(0, 20))
              }
              fullWidth
              helperText={t("lockCredentials.pinHelperText")}
              inputProps={{ inputMode: "numeric", pattern: "[0-9]*" }}
            />
          )}
          <TextField
            label={t("lockCredentials.nameOptional")}
            placeholder={t("lockCredentials.namePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            fullWidth
            helperText={t(
              renameOnly
                ? "lockCredentials.renameHelp"
                : "lockCredentials.nameHelperText",
            )}
            slotProps={{ htmlInput: { maxLength: 128 } }}
          />
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          {t("common.cancel")}
        </Button>
        <Button
          onClick={handleSave}
          variant="contained"
          disabled={saving}
          startIcon={saving ? <CircularProgress size={16} /> : <SaveIcon />}
        >
          {t("common.save")}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export const LockCredentialsPage = () => {
  const { t } = useTranslation();
  const [credentials, setCredentials] = useState<SanitizedLockCredential[]>([]);
  const [names, setNames] = useState<LockCredentialsResponse["names"]>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editCredential, setEditCredential] =
    useState<SanitizedLockCredential | null>(null);
  const [renameOnly, setRenameOnly] = useState(false);

  const loadCredentials = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetchLockCredentials();
      setCredentials(response.credentials);
      setNames(response.names ?? {});
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("lockCredentials.loadFailed"),
      );
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadCredentials();
  }, [loadCredentials]);

  const handleSave = async (
    entityId: string,
    pinCode: string,
    name: string,
  ) => {
    if (renameOnly && editCredential) {
      const current =
        credentials.find(
          (c) =>
            c.entityId === editCredential.entityId &&
            c.slot === editCredential.slot,
        ) ?? editCredential;
      try {
        await renameLockCredential(current, name);
      } catch (err) {
        // a retry then sends the current revision instead of the stale one
        await loadCredentials();
        throw err;
      }
      await loadCredentials();
      return;
    }
    const existing = credentials.find(
      (c) => c.entityId === entityId && c.slot === 1,
    );
    if (!editCredential && existing?.hasPinCode) {
      throw new Error(t("lockCredentials.pinExists"));
    }
    // an empty name clears it, the server keeps the enabled switch
    await updateLockCredential(entityId, { entityId, pinCode, name });
    await loadCredentials();
  };

  const [pendingDelete, setPendingDelete] = useState<{
    entityId: string;
    slot: number;
  } | null>(null);

  const handleDelete = async (entityId: string, slot: number) => {
    setPendingDelete(null);
    try {
      await deleteLockCredential(entityId, slot);
      await loadCredentials();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("lockCredentials.deleteFailed"),
      );
    }
  };

  const handleToggleEnabled = async (credential: SanitizedLockCredential) => {
    try {
      await toggleLockCredentialEnabled(
        credential.entityId,
        !credential.enabled,
        credential.slot,
      );
      await loadCredentials();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("lockCredentials.updateFailed"),
      );
    }
  };

  const handleEdit = (credential: SanitizedLockCredential, rename = false) => {
    setRenameOnly(rename);
    setEditCredential(credential);
    setDialogOpen(true);
  };

  const handleAdd = () => {
    setRenameOnly(false);
    setEditCredential(null);
    setDialogOpen(true);
  };

  return (
    <Box sx={{ p: 2 }}>
      <Box
        sx={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          mb: 3,
        }}
      >
        <Typography variant="h5" component="h1">
          <LockIcon sx={{ mr: 1, verticalAlign: "middle" }} />
          {t("lockCredentials.title")}
        </Typography>
        <Button variant="contained" startIcon={<AddIcon />} onClick={handleAdd}>
          {t("lockCredentials.addCredential")}
        </Button>
      </Box>

      <Alert severity="info" sx={{ mb: 3 }}>
        {t("lockCredentials.info")}
      </Alert>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {loading ? (
        <Box sx={{ display: "flex", justifyContent: "center", p: 4 }}>
          <CircularProgress />
        </Box>
      ) : credentials.length === 0 ? (
        <Card>
          <CardContent sx={{ textAlign: "center", py: 4 }}>
            <LockIcon sx={{ fontSize: 48, color: "text.secondary", mb: 2 }} />
            <Typography variant="h6" color="text.secondary">
              {t("lockCredentials.empty")}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
              {t("lockCredentials.emptyHint")}
            </Typography>
            <Button
              variant="outlined"
              startIcon={<AddIcon />}
              onClick={handleAdd}
            >
              {t("lockCredentials.addFirst")}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <List>
            {credentials.map((credential, index) => {
              // slots 2..10 come from Matter controllers, the form edits slot 1
              const matterSlot = credential.slot > 1;
              const name = credential.name || credential.userName;
              const lock = names?.[credential.entityId];
              const slotText = matterSlot
                ? t("lockCredentials.matterSlot", { slot: credential.slot })
                : "";
              const label = `${name || credential.entityId}${slotText && `, ${slotText}`}`;
              const content = (
                <>
                  <ListItemIcon>
                    <LockIcon
                      color={credential.enabled ? "primary" : "disabled"}
                    />
                  </ListItemIcon>
                  <ListItemText
                    primary={
                      name || entityLabel(credential.entityId, lock?.name)
                    }
                    slotProps={{
                      primary: { sx: { wordBreak: "break-word" } },
                      secondary: { sx: { wordBreak: "break-word" } },
                    }}
                    secondary={
                      <>
                        {name && (
                          <Typography
                            component="span"
                            variant="body2"
                            color="text.secondary"
                          >
                            {entityLabel(credential.entityId, lock?.name)}
                          </Typography>
                        )}
                        {credential.hasPinCode && (
                          <Typography
                            component="span"
                            variant="body2"
                            color="text.secondary"
                            sx={{ ml: name ? 2 : 0 }}
                          >
                            {t("lockCredentials.pinMasked")}
                          </Typography>
                        )}
                        <EntityContext
                          name={lock?.name}
                          deviceName={lock?.deviceName}
                          areaName={lock?.areaName}
                        />
                        {slotText && (
                          <Typography
                            component="span"
                            variant="body2"
                            color="text.secondary"
                            sx={{ display: "block" }}
                          >
                            {slotText}
                          </Typography>
                        )}
                      </>
                    }
                  />
                </>
              );
              return (
                <ListItem
                  key={`${credential.entityId}:${credential.slot}`}
                  divider={index < credentials.length - 1}
                  disablePadding={!matterSlot}
                  sx={{
                    pr: matterSlot ? 21 : undefined,
                    "& > .MuiListItemButton-root": { pr: 21 },
                  }}
                  secondaryAction={
                    <Stack direction="row" alignItems="center" spacing={1}>
                      <Tooltip
                        title={
                          credential.enabled
                            ? t("lockCredentials.disable")
                            : t("lockCredentials.enable")
                        }
                      >
                        <Switch
                          checked={credential.enabled}
                          onChange={() => handleToggleEnabled(credential)}
                          slotProps={{
                            input: {
                              "aria-label": `${t("common.enabled")}: ${label}`,
                            },
                          }}
                        />
                      </Tooltip>
                      <Tooltip title={t("lockCredentials.renameCredential")}>
                        <IconButton
                          onClick={() => handleEdit(credential, true)}
                          aria-label={`${t("lockCredentials.renameCredential")}: ${label}`}
                        >
                          <EditIcon />
                        </IconButton>
                      </Tooltip>
                      <Tooltip title={t("common.delete")}>
                        <IconButton
                          edge="end"
                          onClick={() =>
                            setPendingDelete({
                              entityId: credential.entityId,
                              slot: credential.slot,
                            })
                          }
                          aria-label={`${t("common.delete")}: ${label}`}
                        >
                          <DeleteIcon />
                        </IconButton>
                      </Tooltip>
                    </Stack>
                  }
                >
                  {matterSlot ? (
                    content
                  ) : (
                    <ListItemButton onClick={() => handleEdit(credential)}>
                      {content}
                    </ListItemButton>
                  )}
                </ListItem>
              );
            })}
          </List>
        </Card>
      )}

      <CredentialDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onSave={handleSave}
        initialEntityId={editCredential?.entityId}
        initialName={editCredential?.name}
        isEdit={!!editCredential}
        renameOnly={renameOnly}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("lockCredentials.confirmDeleteTitle")}
        message={t("lockCredentials.confirmDeleteMessage", {
          entity:
            pendingDelete && pendingDelete.slot > 1
              ? `${pendingDelete.entityId}, ${t("lockCredentials.matterSlot", { slot: pendingDelete.slot })}`
              : (pendingDelete?.entityId ?? ""),
        })}
        confirmLabel={t("common.delete")}
        confirmColor="error"
        onConfirm={() => {
          if (pendingDelete)
            handleDelete(pendingDelete.entityId, pendingDelete.slot);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </Box>
  );
};

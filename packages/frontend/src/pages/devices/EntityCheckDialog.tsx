import type {
  EntityCheckReason,
  EntityCheckResponse,
  EntityCheckRow,
} from "@home-assistant-matter-hub/common";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import InfoIcon from "@mui/icons-material/Info";
import WarningIcon from "@mui/icons-material/Warning";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import type { Theme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { fetchEntityCheck } from "../../api/entity-check.ts";
import { EntityContext } from "../../components/endpoints/EndpointName.tsx";
import { EntityAutocomplete } from "../../components/entity-mapping/EntityAutocomplete.tsx";
import { navigation } from "../../routes.tsx";

const NEXT_STEP: Partial<
  Record<EntityCheckReason, "openBridge" | "editBridge" | "openMapping">
> = {
  bridge_not_running: "openBridge",
  hidden_in_ha: "editBridge",
  not_included: "editBridge",
  excluded: "editBridge",
  mapping_disabled: "openMapping",
  unsupported: "openMapping",
  unknown: "openBridge",
};

interface EntityCheckDialogProps {
  open: boolean;
  onClose: () => void;
  onEditMapping: (entityId: string, bridgeId: string) => void;
}

export const EntityCheckDialog = ({
  open,
  onClose,
  onEditMapping,
}: EntityCheckDialogProps) => {
  const { t } = useTranslation();
  const fullScreen = useMediaQuery((theme: Theme) =>
    theme.breakpoints.down("sm"),
  );
  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="sm"
      fullWidth
      fullScreen={fullScreen}
      aria-labelledby="entity-check-title"
    >
      <DialogTitle id="entity-check-title">
        {t("entityCheck.title")}
      </DialogTitle>
      <DialogContent>
        <EntityCheck onEditMapping={onEditMapping} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </DialogActions>
    </Dialog>
  );
};

// its own component, so closing the dialog drops the last check
const EntityCheck = ({
  onEditMapping,
}: Pick<EntityCheckDialogProps, "onEditMapping">) => {
  const { t } = useTranslation();
  const [entityId, setEntityId] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<EntityCheckResponse>();
  const requestRef = useRef(0);

  const reset = () => {
    setError(undefined);
    setResult(undefined);
    // a slow answer for another entity must not show up under this one
    return ++requestRef.current;
  };

  const handleChange = (value: string) => {
    if (value === entityId) return;
    reset();
    setLoading(false);
    setEntityId(value);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const id = entityId.trim();
    if (!id) return;
    const request = reset();
    setLoading(true);
    try {
      const answer = await fetchEntityCheck(id);
      if (request !== requestRef.current) return;
      if (answer) setResult(answer);
      else setError(t("entityCheck.notFound", { entityId: id }));
    } catch (e) {
      if (request !== requestRef.current) return;
      const message = e instanceof Error ? e.message : String(e);
      setError(t("entityCheck.failed", { error: message }));
    }
    setLoading(false);
  };

  return (
    <>
      <Typography variant="body2" color="text.secondary">
        {t("entityCheck.intro")}
      </Typography>
      <Box component="form" onSubmit={handleSubmit}>
        <EntityAutocomplete
          value={entityId}
          onChange={handleChange}
          label={t("entityCheck.entity")}
          placeholder="light.living_room"
          helperText={t("entityCheck.entityHelp")}
        />
        <Button
          type="submit"
          variant="contained"
          // not while loading, that would drop the keyboard focus
          disabled={!entityId.trim()}
          startIcon={
            loading ? <CircularProgress size={16} color="inherit" /> : undefined
          }
        >
          {t("entityCheck.check")}
        </Button>
      </Box>
      <Box role="status" sx={{ mt: 2 }}>
        {error && <Alert severity="error">{error}</Alert>}
        {result && (
          <>
            <Typography
              variant="subtitle1"
              component="h2"
              sx={{ overflowWrap: "anywhere" }}
            >
              {result.name ?? result.entityId}
            </Typography>
            <EntityContext
              name={result.name}
              deviceName={result.deviceName}
              areaName={result.areaName}
            />
            {result.bridges.length === 0 ? (
              <Alert
                severity="info"
                sx={{ mt: 1 }}
                action={
                  <Button
                    component={Link}
                    to={navigation.createBridge}
                    color="inherit"
                    size="small"
                  >
                    {t("entityCheck.createBridge")}
                  </Button>
                }
              >
                {t("entityCheck.noBridges")}
              </Alert>
            ) : (
              <List disablePadding>
                {result.bridges.map((row) => (
                  <BridgeRow
                    key={row.bridgeId}
                    row={row}
                    onOpenMapping={() =>
                      onEditMapping(result.entityId, row.bridgeId)
                    }
                  />
                ))}
              </List>
            )}
          </>
        )}
      </Box>
    </>
  );
};

const BridgeRow = ({
  row,
  onOpenMapping,
}: {
  row: EntityCheckRow;
  onOpenMapping: () => void;
}) => {
  const { t } = useTranslation();
  const { reason, rule, detail, device } = row;
  const step = NEXT_STEP[reason];
  return (
    <ListItem
      alignItems="flex-start"
      disableGutters
      divider
      sx={{ overflowWrap: "anywhere" }}
    >
      <ListItemIcon sx={{ minWidth: 36 }}>
        {reason === "exposed" ? (
          <CheckCircleIcon color="success" />
        ) : reason === "failed" ? (
          <WarningIcon color="warning" />
        ) : (
          <InfoIcon color="info" />
        )}
      </ListItemIcon>
      <ListItemText
        primary={row.bridgeName}
        primaryTypographyProps={{ fontWeight: "bold" }}
        secondaryTypographyProps={{ component: "div" }}
        secondary={
          <>
            {reason === "grouped" && !device
              ? t("entityCheck.groupedUnnamed")
              : t(`entityCheck.reason.${reason}`, {
                  rule: rule && `${rule.type}: ${rule.value}`,
                  detail,
                  device: device?.name
                    ? `${device.name} (${device.entityId})`
                    : device?.entityId,
                })}
            {step && (
              <Box>
                <Button
                  size="small"
                  sx={{ px: 0 }}
                  {...(step === "openMapping"
                    ? { onClick: onOpenMapping }
                    : {
                        component: Link,
                        to:
                          step === "openBridge"
                            ? navigation.bridge(row.bridgeId)
                            : navigation.editBridge(row.bridgeId),
                      })}
                >
                  {t(`entityCheck.${step}`)}
                </Button>
              </Box>
            )}
          </>
        }
      />
    </ListItem>
  );
};

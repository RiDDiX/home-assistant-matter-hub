import {
  type BridgeDataWithMetadata,
  classifyController,
  isServerModeBridge,
} from "@home-assistant-matter-hub/common";
import AddIcon from "@mui/icons-material/Add";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import DevicesIcon from "@mui/icons-material/Devices";
import EditIcon from "@mui/icons-material/Edit";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutline";
import FilterListIcon from "@mui/icons-material/FilterList";
import InfoIcon from "@mui/icons-material/Info";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import QrCode2Icon from "@mui/icons-material/QrCode2";
import RemoveIcon from "@mui/icons-material/Remove";
import SyncIcon from "@mui/icons-material/Sync";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import WifiIcon from "@mui/icons-material/Wifi";
import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Avatar from "@mui/material/Avatar";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import Grid from "@mui/material/Grid";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { QRCodeSVG } from "qrcode.react";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { forceSyncBridge, openCommissioningWindow } from "../../api/bridges.ts";
import { navigation } from "../../routes.tsx";
import { timeAgo } from "../../time.ts";
import { EntityContext, entityLabel } from "../endpoints/EndpointName.tsx";
import { FabricList } from "../fabric/FabricList.tsx";
import { copyText } from "../misc/copy-text.ts";
import { useNotifications } from "../notifications/use-notifications.ts";

// bigger hit area on touch screens only
const touchTarget = { "@media (pointer: coarse)": { p: 1.25 } };

export interface BridgeDetailsProps {
  readonly bridge: BridgeDataWithMetadata;
}

export const BridgeDetails = ({ bridge }: BridgeDetailsProps) => {
  const { t } = useTranslation();
  const serverMode = isServerModeBridge(bridge.featureFlags);
  return (
    <Grid container spacing={2}>
      {serverMode && bridge.featureFlags?.vacuumOnOff === false && (
        <Grid size={{ xs: 12 }}>
          <Alert severity="warning" icon={<WarningAmberIcon />}>
            <AlertTitle>{t("bridgeUi.vacuumOnOffDisabled")}</AlertTitle>
            <Trans i18nKey="bridgeUi.vacuumOnOffDisabledHelp" />
          </Alert>
        </Grid>
      )}
      {!serverMode && bridge.featureFlags?.vacuumOnOff && (
        <Grid size={{ xs: 12 }}>
          <Alert severity="info" icon={<WarningAmberIcon />}>
            <AlertTitle>{t("bridgeUi.vacuumOnOffEnabled")}</AlertTitle>
            <Trans i18nKey="bridgeUi.vacuumOnOffEnabledHelp" />
          </Alert>
        </Grid>
      )}
      <Grid size={{ xs: 12, md: 4 }}>
        <PairingCard bridge={bridge} />
      </Grid>
      <Grid size={{ xs: 12, md: 4 }}>
        <InfoCard bridge={bridge} />
      </Grid>
      <Grid size={{ xs: 12, md: 4 }}>
        <FabricsCard bridge={bridge} />
      </Grid>
      <Grid size={{ xs: 12 }}>
        <FiltersCard bridge={bridge} />
      </Grid>
      <Grid size={{ xs: 12 }} sx={{ "&:empty": { display: "none" } }}>
        <ControllerWarnings bridge={bridge} />
      </Grid>
      <Grid size={{ xs: 12 }} sx={{ "&:empty": { display: "none" } }}>
        <FailedEntities bridge={bridge} />
      </Grid>
    </Grid>
  );
};

function useCopyToClipboard() {
  const { t } = useTranslation();
  const notification = useNotifications();
  return async (text: string) => {
    const copied = await copyText(text);
    notification.show(
      copied
        ? { message: t("common.copied"), severity: "success" }
        : { message: t("common.copyFailed"), severity: "error" },
    );
  };
}

const PairingCard = ({ bridge }: { bridge: BridgeDataWithMetadata }) => {
  const { t } = useTranslation();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const notification = useNotifications();
  const copyToClipboard = useCopyToClipboard();

  const handleOpenCommissioningWindow = async () => {
    setOpening(true);
    try {
      await openCommissioningWindow(bridge.id);
      setDialogOpen(true);
    } catch (e) {
      notification.show({
        message: t("bridgeUi.windowFailed", {
          error: e instanceof Error ? e.message : String(e),
        }),
        severity: "error",
      });
    } finally {
      setOpening(false);
    }
  };

  if (!bridge.commissioning) {
    return (
      <Card sx={{ height: "100%" }}>
        <CardContent>
          <Box display="flex" alignItems="center" gap={1} mb={2}>
            <Avatar sx={{ bgcolor: "grey.500" }}>
              <QrCode2Icon />
            </Avatar>
            <Typography variant="h6">{t("bridge.pairing")}</Typography>
          </Box>
          <Typography color="text.secondary">
            {t("bridge.bridgeNotRunning")}
          </Typography>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <Card sx={{ height: "100%" }}>
        <CardContent>
          <Box display="flex" alignItems="center" gap={1} mb={2}>
            <Avatar sx={{ bgcolor: "primary.main" }}>
              <QrCode2Icon />
            </Avatar>
            <Typography variant="h6">{t("bridge.pairing")}</Typography>
          </Box>

          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {t(pairDescriptionKey(bridge))}
          </Typography>

          <Box
            display="flex"
            flexDirection="column"
            alignItems="center"
            gap={2}
          >
            <Box position="relative">
              {bridge.commissioning.isCommissioned && (
                <Box
                  position="absolute"
                  top="50%"
                  left="50%"
                  sx={{
                    transform: "translate(-50%, -50%) rotate(-45deg)",
                    zIndex: 1,
                  }}
                >
                  <Chip
                    label={t("bridge.commissioned")}
                    color="success"
                    size="small"
                  />
                </Box>
              )}
              <Box
                sx={{
                  background: "white",
                  padding: 1,
                  borderRadius: 1,
                  opacity: bridge.commissioning.isCommissioned ? 0.5 : 1,
                }}
              >
                <QRCodeSVG
                  value={bridge.commissioning.qrPairingCode}
                  size={120}
                />
              </Box>
            </Box>

            <Stack spacing={1} width="100%">
              <Box
                display="flex"
                alignItems="center"
                justifyContent="space-between"
              >
                <Typography variant="body2" color="text.secondary">
                  {t("bridge.manualCode")}:
                </Typography>
                <Box display="flex" alignItems="center" gap={0.5}>
                  <Typography variant="body2" fontFamily="monospace">
                    {bridge.commissioning.manualPairingCode}
                  </Typography>
                  <Tooltip title={t("common.copy")}>
                    <IconButton
                      size="small"
                      sx={touchTarget}
                      onClick={() =>
                        copyToClipboard(bridge.commissioning!.manualPairingCode)
                      }
                    >
                      <ContentCopyIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                </Box>
              </Box>
            </Stack>

            {bridge.commissioning.isCommissioned && (
              <Button
                variant="outlined"
                size="small"
                startIcon={
                  opening ? <CircularProgress size={16} /> : <QrCode2Icon />
                }
                onClick={handleOpenCommissioningWindow}
                disabled={opening}
                fullWidth
              >
                {opening
                  ? t("bridge.openingWindow")
                  : t("bridge.addController")}
              </Button>
            )}
          </Box>
        </CardContent>
      </Card>

      <PairingDialog
        bridge={bridge}
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
      />
    </>
  );
};

const InfoCard = ({ bridge }: { bridge: BridgeDataWithMetadata }) => {
  const { t } = useTranslation();
  return (
    <Card sx={{ height: "100%" }}>
      <CardContent>
        <Box display="flex" alignItems="center" gap={1} mb={2}>
          <Avatar sx={{ bgcolor: "info.main" }}>
            <InfoIcon />
          </Avatar>
          <Typography variant="h6">{t("bridge.bridgeInfo")}</Typography>
        </Box>

        <Stack spacing={1.5}>
          <Box>
            <Typography variant="caption" color="text.secondary">
              {t("bridge.bridgeId")}
            </Typography>
            <Typography variant="body2" fontFamily="monospace" noWrap>
              {bridge.id}
            </Typography>
          </Box>
          <Divider />
          <Box display="flex" justifyContent="space-between">
            <Typography variant="body2" color="text.secondary">
              {t("common.port")}
            </Typography>
            <Typography variant="body2" fontWeight="medium">
              {bridge.port}
            </Typography>
          </Box>
          <Box display="flex" justifyContent="space-between">
            <Typography variant="body2" color="text.secondary">
              {t("common.devices")}
            </Typography>
            <Chip
              icon={<DevicesIcon />}
              label={bridge.deviceCount}
              size="small"
              color="primary"
              variant="outlined"
            />
          </Box>
          {bridge.commissioning && (
            <>
              <Box display="flex" justifyContent="space-between">
                <Typography variant="body2" color="text.secondary">
                  {t("bridge.passcode")}
                </Typography>
                <Typography variant="body2" fontFamily="monospace">
                  {bridge.commissioning.passcode}
                </Typography>
              </Box>
              <Box display="flex" justifyContent="space-between">
                <Typography variant="body2" color="text.secondary">
                  {t("bridge.discriminator")}
                </Typography>
                <Typography variant="body2" fontFamily="monospace">
                  {bridge.commissioning.discriminator}
                </Typography>
              </Box>
            </>
          )}
        </Stack>
      </CardContent>
    </Card>
  );
};

const FabricsCard = ({ bridge }: { bridge: BridgeDataWithMetadata }) => {
  const { t } = useTranslation();
  const fabrics = bridge.commissioning?.fabrics ?? [];
  const [syncing, setSyncing] = useState(false);
  const notification = useNotifications();

  const handleForceSync = async () => {
    setSyncing(true);
    try {
      const result = await forceSyncBridge(bridge.id);
      notification.show({
        message: t("bridgeUi.syncSuccess", { count: result.syncedCount }),
        severity: "success",
      });
    } catch (e) {
      notification.show({
        message: t("bridgeUi.syncFailed", {
          error: e instanceof Error ? e.message : String(e),
        }),
        severity: "error",
      });
    } finally {
      setSyncing(false);
    }
  };

  return (
    <Card sx={{ height: "100%" }}>
      <CardContent>
        <Box display="flex" alignItems="center" gap={1} mb={2}>
          <Avatar
            sx={{ bgcolor: fabrics.length > 0 ? "success.main" : "grey.500" }}
          >
            <WifiIcon />
          </Avatar>
          <Typography variant="h6">
            {t("bridge.connectedFabrics", { count: fabrics.length })}
          </Typography>
          <Tooltip title={t("bridge.fabricTooltip")}>
            <InfoOutlinedIcon
              fontSize="small"
              color="action"
              sx={{ cursor: "help" }}
            />
          </Tooltip>
        </Box>

        {fabrics.length === 0 ? (
          <Typography color="text.secondary">
            {t("bridge.noFabrics")}
          </Typography>
        ) : (
          <Stack spacing={2}>
            <FabricList fabrics={fabrics} />
            <Tooltip title={t("bridge.forceSyncTooltip")}>
              <Button
                variant="outlined"
                size="small"
                startIcon={
                  syncing ? <CircularProgress size={16} /> : <SyncIcon />
                }
                onClick={handleForceSync}
                disabled={syncing}
                fullWidth
              >
                {syncing ? t("bridge.syncing") : t("bridge.forceSync")}
              </Button>
            </Tooltip>
          </Stack>
        )}
      </CardContent>
    </Card>
  );
};

const FiltersCard = ({ bridge }: { bridge: BridgeDataWithMetadata }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const hasFilters =
    bridge.filter.include.length > 0 || bridge.filter.exclude.length > 0;

  return (
    <Card>
      <CardContent>
        <Box display="flex" alignItems="center" gap={1} mb={2}>
          <Avatar sx={{ bgcolor: "warning.main" }}>
            <FilterListIcon />
          </Avatar>
          <Typography variant="h6" sx={{ flexGrow: 1 }}>
            {t("bridge.entityFilters")}
          </Typography>
          <Tooltip
            title={
              hasFilters ? t("bridge.editFilters") : t("bridge.addFilters")
            }
          >
            <IconButton
              size="small"
              sx={touchTarget}
              onClick={() => navigate(navigation.editBridge(bridge.id))}
            >
              {hasFilters ? <EditIcon /> : <AddIcon />}
            </IconButton>
          </Tooltip>
        </Box>

        {hasFilters ? (
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {bridge.filter.include.map((filter) => (
              <Chip
                key={`include-${filter.type}-${filter.value}`}
                size="small"
                icon={<AddIcon />}
                label={
                  <span>
                    <strong>{filter.type}</strong>: {filter.value}
                  </span>
                }
                color="success"
                variant="outlined"
              />
            ))}
            {bridge.filter.exclude.map((filter) => (
              <Chip
                key={`exclude-${filter.type}-${filter.value}`}
                size="small"
                icon={<RemoveIcon />}
                label={
                  <span>
                    <strong>{filter.type}</strong>: {filter.value}
                  </span>
                }
                color="error"
                variant="outlined"
              />
            ))}
          </Stack>
        ) : (
          <Typography variant="body2" color="text.secondary">
            {t("bridge.noFilters")}
          </Typography>
        )}
      </CardContent>
    </Card>
  );
};

function pairDescriptionKey(bridge: BridgeDataWithMetadata): string {
  const hubs = new Set(
    (bridge.commissioning?.fabrics ?? [])
      .map((fabric) => classifyController(fabric.rootVendorId))
      .filter(
        (hub): hub is "apple" | "google" | "alexa" =>
          hub === "apple" || hub === "google" || hub === "alexa",
      ),
  );
  if (hubs.size !== 1) {
    return "bridge.pairDescription";
  }
  if (hubs.has("apple")) {
    return "bridge.pairDescriptionAppleHome";
  }
  if (hubs.has("google")) {
    return "bridge.pairDescriptionGoogleHome";
  }
  return "bridge.pairDescriptionAlexa";
}

const PairingDialog = ({
  bridge,
  open,
  onClose,
}: {
  bridge: BridgeDataWithMetadata;
  open: boolean;
  onClose: () => void;
}) => {
  const { t } = useTranslation();
  const copyToClipboard = useCopyToClipboard();
  if (!bridge.commissioning) {
    return null;
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>
        <Box display="flex" alignItems="center" gap={1}>
          <QrCode2Icon />
          {t("bridge.addController")}
        </Box>
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" gutterBottom>
          {t("bridge.scanQrCode")}
        </Typography>

        <Box display="flex" justifyContent="center" my={3}>
          <Box
            sx={{
              background: "white",
              padding: 2,
              borderRadius: 1,
            }}
          >
            <QRCodeSVG value={bridge.commissioning.qrPairingCode} size={200} />
          </Box>
        </Box>

        <Stack spacing={1}>
          <Box
            display="flex"
            alignItems="center"
            justifyContent="space-between"
          >
            <Typography variant="body2">
              <strong>{t("bridge.manualCode")}:</strong>{" "}
              {bridge.commissioning.manualPairingCode}
            </Typography>
            <Tooltip title={t("common.copy")}>
              <IconButton
                size="small"
                sx={touchTarget}
                onClick={() =>
                  copyToClipboard(bridge.commissioning!.manualPairingCode)
                }
              >
                <ContentCopyIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Box>
          <Box
            display="flex"
            alignItems="center"
            justifyContent="space-between"
          >
            <Typography variant="body2">
              <strong>{t("bridge.passcode")}:</strong>{" "}
              {bridge.commissioning.passcode}
            </Typography>
            <Tooltip title={t("common.copy")}>
              <IconButton
                size="small"
                sx={touchTarget}
                onClick={() =>
                  copyToClipboard(bridge.commissioning!.passcode.toString())
                }
              >
                <ContentCopyIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Box>
          <Box
            display="flex"
            alignItems="center"
            justifyContent="space-between"
          >
            <Typography variant="body2">
              <strong>{t("bridge.discriminator")}:</strong>{" "}
              {bridge.commissioning.discriminator}
            </Typography>
            <Tooltip title={t("common.copy")}>
              <IconButton
                size="small"
                sx={touchTarget}
                onClick={() =>
                  copyToClipboard(
                    bridge.commissioning!.discriminator.toString(),
                  )
                }
              >
                <ContentCopyIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Box>
        </Stack>

        <Alert severity="info" sx={{ mt: 2 }}>
          <Typography variant="body2">
            {t("bridgeUi.multiController")}
          </Typography>
        </Alert>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </DialogActions>
    </Dialog>
  );
};

const ControllerWarnings = ({ bridge }: { bridge: BridgeDataWithMetadata }) => {
  const { t } = useTranslation();
  const warnings = bridge.controllerWarnings;
  if (!warnings || warnings.length === 0) {
    return null;
  }

  return (
    <Card>
      <CardContent>
        <Alert severity="warning" icon={<ErrorOutlineIcon />}>
          <AlertTitle>
            {t("bridgeUi.controllerWarnings", { count: warnings.length })}
          </AlertTitle>
          <Typography variant="body2" component="div">
            {t("bridgeUi.controllerWarningsIntro")}
          </Typography>
          <Box sx={{ mt: 1, maxHeight: 200, overflow: "auto" }}>
            {warnings.map((w) => (
              <Box
                key={`${w.entityId}:${w.deviceTypeId}:${w.controller}`}
                sx={{ mb: 0.5 }}
              >
                <Typography variant="body2" component="span" fontWeight="bold">
                  {entityLabel(w.entityId, w.name)}
                </Typography>
                <Typography
                  variant="body2"
                  component="span"
                  color="text.secondary"
                >
                  {" "}
                  {t("bridgeUi.controllerWarningOn", {
                    controller: w.controllerLabel,
                  })}
                  {w.note ? ` (${w.note})` : ""}
                </Typography>
                <EntityContext
                  name={w.name}
                  deviceName={w.deviceName}
                  areaName={w.areaName}
                />
              </Box>
            ))}
          </Box>
        </Alert>
      </CardContent>
    </Card>
  );
};

export const FailedEntities = ({
  bridge,
}: {
  bridge: BridgeDataWithMetadata;
}) => {
  const { t } = useTranslation();
  const failedEntities = bridge.failedEntities;
  if (!failedEntities || failedEntities.length === 0) {
    return null;
  }

  return (
    <Card>
      <CardContent>
        <Alert severity="warning" icon={<ErrorOutlineIcon />}>
          <AlertTitle>
            {t("bridge.failedEntities")} ({failedEntities.length})
          </AlertTitle>
          <Typography variant="body2" component="div">
            {t("bridgeUi.failedEntitiesIntro")}
          </Typography>
          <Box sx={{ mt: 1, maxHeight: 200, overflow: "auto" }}>
            {failedEntities.map((entity) => (
              <Box
                key={entity.entityId}
                sx={{ mb: 0.5, overflowWrap: "anywhere" }}
              >
                <Typography variant="body2" component="span" fontWeight="bold">
                  {entityLabel(entity.entityId, entity.name)}
                </Typography>
                <Typography
                  variant="body2"
                  component="span"
                  color="text.secondary"
                >
                  {", "}
                  {entity.reason}
                  {entity.failedAt ? ` (${timeAgo(entity.failedAt)})` : ""}
                </Typography>
                <EntityContext
                  name={entity.name}
                  deviceName={entity.deviceName}
                  areaName={entity.areaName}
                />
              </Box>
            ))}
          </Box>
        </Alert>
      </CardContent>
    </Card>
  );
};

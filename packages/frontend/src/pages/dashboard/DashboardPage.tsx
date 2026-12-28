import AccountTreeIcon from "@mui/icons-material/AccountTree";
import AddIcon from "@mui/icons-material/Add";
import AutoFixHighIcon from "@mui/icons-material/AutoFixHigh";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import CloseIcon from "@mui/icons-material/Close";
import DevicesIcon from "@mui/icons-material/Devices";
import ErrorIcon from "@mui/icons-material/Error";
import HomeIcon from "@mui/icons-material/Home";
import HubIcon from "@mui/icons-material/Hub";
import LabelIcon from "@mui/icons-material/Label";
import LinkIcon from "@mui/icons-material/Link";
import LockIcon from "@mui/icons-material/Lock";
import MapIcon from "@mui/icons-material/Map";
import MonitorHeartIcon from "@mui/icons-material/MonitorHeart";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import RestartAltIcon from "@mui/icons-material/RestartAlt";
import RocketLaunchIcon from "@mui/icons-material/RocketLaunch";
import SettingsIcon from "@mui/icons-material/Settings";
import StopIcon from "@mui/icons-material/Stop";
import TuneIcon from "@mui/icons-material/Tune";
import WarningIcon from "@mui/icons-material/Warning";
import Alert from "@mui/material/Alert";
import Avatar from "@mui/material/Avatar";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardActionArea from "@mui/material/CardActionArea";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import Grid from "@mui/material/Grid";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import { useTheme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import {
  checkBridgeIconExists,
  getBridgeIconUrl,
} from "../../api/bridge-icons.ts";
import {
  restartAllBridges,
  startAllBridges,
  stopAllBridges,
} from "../../api/bridges.ts";
import { assertOk } from "../../api/fetch-utils.ts";
import { BridgeWizard } from "../../components/bridge/BridgeWizard.tsx";
import {
  getBridgeIcon,
  getBridgeIconColor,
} from "../../components/bridge/bridgeIconUtils.ts";
import { ConfirmDialog } from "../../components/misc/ConfirmDialog.tsx";
import { useNotifications } from "../../components/notifications/use-notifications.ts";
import { useBridges } from "../../hooks/data/bridges.ts";
import { useDashboardWidgets } from "../../hooks/use-dashboard-widgets.ts";
import { navigation } from "../../routes.tsx";
import { safeStorage } from "../../safe-storage.ts";
import { loadBridges } from "../../state/bridges/bridge-actions.ts";
import { useAppDispatch } from "../../state/hooks.ts";
import { DashboardCustomizeDialog } from "./DashboardCustomizeDialog.tsx";

interface HealthSummary {
  status: "healthy" | "degraded" | "unhealthy";
  version: string;
  uptime: number;
  services: {
    homeAssistant: { connected: boolean };
    bridges: {
      total: number;
      running: number;
      stopped: number;
      failed: number;
    };
  };
  bridgeDetails: Array<{
    id: string;
    name: string;
    status: string;
    deviceCount: number;
    fabricCount: number;
    failedEntityCount: number;
    priority: number;
  }>;
}

const formatUptime = (seconds: number): string => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
};

function StatCard({
  title,
  value,
  icon,
  color,
  subtitle,
  onClick,
}: {
  title: string;
  value: string | number;
  icon: React.ReactNode;
  color: string;
  subtitle?: React.ReactNode;
  onClick?: () => void;
}) {
  const content = (
    <CardContent sx={{ py: 2, "&:last-child": { pb: 2 } }}>
      <Box
        display="flex"
        sx={{
          flexDirection: { xs: "column", sm: "row" },
          alignItems: "center",
          gap: { xs: 1, sm: 2 },
          textAlign: { xs: "center", sm: "left" },
        }}
      >
        <Avatar
          sx={{
            bgcolor: `${color}20`,
            color,
            width: { xs: 40, sm: 48 },
            height: { xs: 40, sm: 48 },
            flexShrink: 0,
          }}
        >
          {icon}
        </Avatar>
        <Box sx={{ minWidth: 0 }}>
          <Typography
            fontWeight={700}
            lineHeight={1.1}
            noWrap
            sx={{ fontSize: { xs: "1.5rem", sm: "2.125rem" } }}
          >
            {value}
          </Typography>
          <Typography variant="body2" color="text.secondary" noWrap>
            {title}
          </Typography>
          {subtitle && (
            <Typography variant="caption" color="text.secondary" noWrap>
              {subtitle}
            </Typography>
          )}
        </Box>
      </Box>
    </CardContent>
  );

  return (
    <Card variant="outlined" sx={{ height: "100%" }}>
      {onClick ? (
        <CardActionArea onClick={onClick} sx={{ height: "100%" }}>
          {content}
        </CardActionArea>
      ) : (
        content
      )}
    </Card>
  );
}

function BridgeMiniCard({
  bridge,
  order,
  onClick,
}: {
  bridge: HealthSummary["bridgeDetails"][0];
  order: number;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const { content: bridges } = useBridges();
  const bridgeData = bridges?.find((b) => b.id === bridge.id);
  const [hasCustomIcon, setHasCustomIcon] = useState(false);

  useEffect(() => {
    checkBridgeIconExists(bridge.id).then(setHasCustomIcon);
  }, [bridge.id]);

  // the store is fed by the websocket, the health poll lags up to 15 s
  const status = bridgeData?.status ?? bridge.status;
  const statusColor =
    status === "running"
      ? "success"
      : status === "failed"
        ? "error"
        : "default";

  return (
    <Card variant="outlined">
      <CardActionArea onClick={onClick}>
        <CardContent sx={{ py: 1.5, "&:last-child": { pb: 1.5 } }}>
          <Box display="flex" alignItems="center" gap={1.5}>
            <Chip
              label={`#${order}`}
              size="small"
              color="primary"
              variant="outlined"
              sx={{
                minWidth: 28,
                height: 22,
                fontSize: "0.65rem",
                fontWeight: "bold",
                flexShrink: 0,
              }}
            />
            {hasCustomIcon ? (
              <Box
                component="img"
                src={getBridgeIconUrl(bridge.id)}
                alt={bridge.name}
                sx={{
                  width: 36,
                  height: 36,
                  borderRadius: "50%",
                  objectFit: "cover",
                }}
              />
            ) : (
              bridgeData && (
                <Avatar
                  sx={{
                    bgcolor: getBridgeIconColor(bridgeData),
                    width: 36,
                    height: 36,
                  }}
                >
                  {(() => {
                    const Icon = getBridgeIcon(bridgeData);
                    return <Icon sx={{ fontSize: 20 }} />;
                  })()}
                </Avatar>
              )
            )}
            <Box flex={1} minWidth={0}>
              <Typography variant="subtitle2" noWrap>
                {bridge.name}
              </Typography>
              <Stack direction="row" spacing={0.5} alignItems="center">
                <Chip
                  label={t(`common.${status}`, { defaultValue: status })}
                  size="small"
                  color={statusColor}
                  sx={{ height: 18, fontSize: "0.65rem" }}
                />
                <Typography variant="caption" color="text.secondary">
                  {t("dashboard.deviceCount", { count: bridge.deviceCount })}
                </Typography>
                {bridge.fabricCount > 0 && (
                  <Typography variant="caption" color="text.secondary">
                    ·{" "}
                    {t("dashboard.fabricCount", { count: bridge.fabricCount })}
                  </Typography>
                )}
              </Stack>
            </Box>
            {bridge.failedEntityCount > 0 && (
              <Chip
                icon={<WarningIcon sx={{ fontSize: 14 }} />}
                label={bridge.failedEntityCount}
                size="small"
                color="warning"
                variant="outlined"
                sx={{ height: 22 }}
              />
            )}
          </Box>
        </CardContent>
      </CardActionArea>
    </Card>
  );
}

function NavCard({
  title,
  icon,
  onClick,
}: {
  title: string;
  icon: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Card variant="outlined">
      <CardActionArea onClick={onClick}>
        <CardContent sx={{ py: 1.5, "&:last-child": { pb: 1.5 } }}>
          <Box display="flex" alignItems="center" gap={1.5}>
            <Avatar
              sx={{
                bgcolor: "action.selected",
                color: "text.secondary",
                width: 36,
                height: 36,
              }}
            >
              {icon}
            </Avatar>
            <Typography variant="subtitle2">{title}</Typography>
          </Box>
        </CardContent>
      </CardActionArea>
    </Card>
  );
}

export const DashboardPage = () => {
  const { t } = useTranslation();
  const theme = useTheme();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const notifications = useNotifications();
  const [health, setHealth] = useState<HealthSummary | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [bulkAction, setBulkAction] = useState(false);
  const bulkGuard = useRef(false);
  const [confirmAction, setConfirmAction] = useState<"stop" | "restart" | null>(
    null,
  );
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const widgets = useDashboardWidgets();
  const [successDismissed, setSuccessDismissed] = useState(
    () => safeStorage.get("hamh-first-success-dismissed") === "true",
  );

  // a failed poll keeps the last data, so only the first load can end empty
  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch("api/health/detailed");
      await assertOk(res, "Request failed");
      setHealth(await res.json());
      setHealthError(null);
    } catch (e) {
      // the next poll retries
      setHealthError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const handleBulkAction = useCallback(
    async (action: "start" | "stop" | "restart") => {
      setConfirmAction(null);
      if (bulkGuard.current) return;
      bulkGuard.current = true;
      setBulkAction(true);
      try {
        const labels = {
          start: t("bridge.actionStarted"),
          stop: t("bridge.actionStopped"),
          restart: t("bridge.actionRestarted"),
        };
        const fns = {
          start: startAllBridges,
          stop: stopAllBridges,
          restart: restartAllBridges,
        };
        const result = await fns[action]();
        notifications.show({
          message: t("bridge.actionResult", {
            label: labels[action],
            count: result.count,
          }),
          severity: "success",
        });
        await fetchHealth();
      } catch (e) {
        notifications.show({
          message:
            e instanceof Error
              ? e.message
              : t("bridge.actionFailed", { action: t(`bridge.${action}`) }),
          severity: "error",
        });
      } finally {
        setBulkAction(false);
        bulkGuard.current = false;
      }
    },
    [fetchHealth, notifications, t],
  );

  useEffect(() => {
    fetchHealth();
    const interval = setInterval(fetchHealth, 15000);
    return () => clearInterval(interval);
  }, [fetchHealth]);

  const totalDevices = useMemo(
    () => health?.bridgeDetails.reduce((sum, b) => sum + b.deviceCount, 0) ?? 0,
    [health],
  );

  const totalFabrics = useMemo(() => {
    if (!health?.bridgeDetails) return 0;
    return health.bridgeDetails.reduce((sum, b) => sum + b.fabricCount, 0);
  }, [health]);

  const totalFailed = useMemo(
    () =>
      health?.bridgeDetails.reduce((sum, b) => sum + b.failedEntityCount, 0) ??
      0,
    [health],
  );

  if (loading) {
    return (
      <Box display="flex" justifyContent="center" p={8}>
        <CircularProgress />
      </Box>
    );
  }

  if (!health) {
    return (
      <Box>
        <Box display="flex" alignItems="center" gap={2} mb={3}>
          <HomeIcon color="primary" fontSize="large" />
          <Typography variant="h5" fontWeight={600} component="h1">
            {t("dashboard.title")}
          </Typography>
        </Box>
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={fetchHealth}>
              {t("common.refresh")}
            </Button>
          }
        >
          {t("health.unableToLoad")}
          {healthError ? `: ${healthError}` : ""}
        </Alert>
      </Box>
    );
  }

  const bridges = health.services.bridges;
  const haConnected = health.services.homeAssistant.connected;
  const hasBridges = bridges.total > 0;

  return (
    <Box>
      <Box display="flex" alignItems="center" gap={2} mb={3}>
        <HomeIcon color="primary" fontSize="large" />
        <Typography variant="h5" component="h1">
          {t("dashboard.title")}
        </Typography>
        {hasBridges && (
          <IconButton
            size="small"
            onClick={() => setCustomizeOpen(true)}
            sx={{ ml: "auto" }}
            title={t("dashboard.customizeDashboard")}
            aria-label={t("dashboard.customizeDashboard")}
          >
            <TuneIcon />
          </IconButton>
        )}
      </Box>

      {hasBridges && totalFabrics > 0 && !successDismissed && (
        <Alert
          severity="success"
          sx={{ mb: 2 }}
          action={
            <IconButton
              size="small"
              color="inherit"
              aria-label={t("common.close")}
              onClick={() => {
                setSuccessDismissed(true);
                safeStorage.set("hamh-first-success-dismissed", "true");
              }}
            >
              <CloseIcon fontSize="small" />
            </IconButton>
          }
        >
          {t("dashboard.successMessage", { count: totalFabrics })}
        </Alert>
      )}

      {!hasBridges && (
        <Card
          sx={{
            mb: 3,
            background: (t) =>
              `linear-gradient(135deg, ${t.palette.primary.dark}15, ${t.palette.secondary.dark}15)`,
            border: "1px solid",
            borderColor: "divider",
          }}
        >
          <CardContent sx={{ textAlign: "center", py: 5, px: 3 }}>
            <HubIcon sx={{ fontSize: 56, color: "primary.main", mb: 2 }} />
            <Typography variant="h5" fontWeight={600} gutterBottom>
              {t("dashboard.welcome")}
            </Typography>
            <Typography
              variant="body1"
              color="text.secondary"
              sx={{ maxWidth: 520, mx: "auto", mb: 4 }}
            >
              {t("dashboard.welcomeDescription")}
            </Typography>
            <Stack
              direction={{ xs: "column", sm: "row" }}
              spacing={2}
              justifyContent="center"
              sx={{ mb: 3 }}
            >
              <Button
                variant="contained"
                size="small"
                startIcon={<AutoFixHighIcon />}
                onClick={() => setWizardOpen(true)}
              >
                {t("bridgeWizard.title")}
              </Button>
              <Button
                variant="outlined"
                size="small"
                startIcon={<MapIcon />}
                onClick={() => navigate(navigation.areaSetup)}
              >
                {t("dashboard.setupByArea")}
              </Button>
              <Button
                variant="outlined"
                size="small"
                startIcon={<AddIcon />}
                onClick={() => navigate(navigation.createBridge)}
              >
                {t("dashboard.manualSetup")}
              </Button>
            </Stack>
            <Button
              size="small"
              endIcon={<OpenInNewIcon sx={{ fontSize: 14 }} />}
              href={navigation.documentation}
              target="_blank"
              rel="noopener"
            >
              {t("dashboard.documentation")}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Customizable widget sections */}
      {hasBridges &&
        widgets.visibleWidgets.map((widgetId, idx) => (
          <Box key={widgetId}>
            {idx > 0 && <Divider sx={{ my: 3 }} />}

            {widgetId === "stats" && (
              <Grid container spacing={2} sx={{ mb: 3 }}>
                <Grid size={{ xs: 6, md: 3 }}>
                  <StatCard
                    title={t("nav.bridges")}
                    value={bridges.total}
                    icon={<HubIcon />}
                    color={theme.palette.success.main}
                    subtitle={
                      bridges.failed > 0
                        ? `${t("dashboard.bridgeStatusRunning", { running: bridges.running })} · ${t("dashboard.bridgeStatusFailed", { failed: bridges.failed })}`
                        : t("dashboard.bridgeStatusRunning", {
                            running: bridges.running,
                          })
                    }
                    onClick={() => navigate(navigation.bridges)}
                  />
                </Grid>
                <Grid size={{ xs: 6, md: 3 }}>
                  <StatCard
                    title={t("common.devices")}
                    value={totalDevices}
                    icon={<DevicesIcon />}
                    color={theme.palette.primary.main}
                    subtitle={
                      totalFailed > 0 ? (
                        <Chip
                          icon={<WarningIcon sx={{ fontSize: 14 }} />}
                          label={t("dashboard.devicesFailed", {
                            count: totalFailed,
                          })}
                          size="small"
                          color="warning"
                          variant="outlined"
                          clickable
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`${navigation.devices}?showFailed=true`);
                          }}
                          sx={{ height: 22, fontSize: "0.7rem" }}
                        />
                      ) : undefined
                    }
                    onClick={() => navigate(navigation.devices)}
                  />
                </Grid>
                <Grid size={{ xs: 6, md: 3 }}>
                  <StatCard
                    title={t("common.fabrics")}
                    value={totalFabrics}
                    icon={<LinkIcon />}
                    color={theme.palette.secondary.main}
                    onClick={() => navigate(navigation.networkMap)}
                  />
                </Grid>
                <Grid size={{ xs: 6, md: 3 }}>
                  <StatCard
                    title={t("dashboard.haConnection")}
                    value={
                      haConnected ? t("common.online") : t("common.offline")
                    }
                    icon={haConnected ? <CheckCircleIcon /> : <ErrorIcon />}
                    color={
                      haConnected
                        ? theme.palette.success.main
                        : theme.palette.error.main
                    }
                    subtitle={`${t("health.uptime")} ${formatUptime(health.uptime)}`}
                  />
                </Grid>
              </Grid>
            )}

            {widgetId === "bridges" && (
              <>
                <Box
                  display="flex"
                  alignItems="center"
                  justifyContent="space-between"
                  mb={2}
                  flexWrap="wrap"
                  gap={1}
                >
                  <Typography variant="h6">{t("nav.bridges")}</Typography>
                </Box>

                <Stack
                  direction="row"
                  spacing={1.5}
                  sx={{ mb: 2 }}
                  flexWrap="wrap"
                  useFlexGap
                >
                  <Button
                    variant="contained"
                    startIcon={<AutoFixHighIcon />}
                    onClick={() => setWizardOpen(true)}
                    size="large"
                  >
                    {t("dashboard.bridgeWizard")}
                  </Button>
                  <Button
                    variant="outlined"
                    startIcon={<AddIcon />}
                    onClick={() => navigate(navigation.createBridge)}
                    size="large"
                  >
                    {t("dashboard.createBridge")}
                  </Button>
                  <Button
                    variant="outlined"
                    startIcon={<MapIcon />}
                    onClick={() => navigate(navigation.areaSetup)}
                    size="large"
                  >
                    {t("dashboard.areaSetup")}
                  </Button>
                  <Divider orientation="vertical" flexItem />
                  <Button
                    variant="outlined"
                    color="success"
                    startIcon={<PlayArrowIcon />}
                    disabled={bulkAction}
                    onClick={() => handleBulkAction("start")}
                  >
                    {t("dashboard.startAll")}
                  </Button>
                  <Button
                    variant="outlined"
                    color="error"
                    startIcon={<StopIcon />}
                    disabled={bulkAction}
                    onClick={() => setConfirmAction("stop")}
                  >
                    {t("dashboard.stopAll")}
                  </Button>
                  <Button
                    variant="outlined"
                    color="warning"
                    startIcon={<RestartAltIcon />}
                    disabled={bulkAction}
                    onClick={() => setConfirmAction("restart")}
                  >
                    {t("dashboard.restartAll")}
                  </Button>
                </Stack>

                {health.bridgeDetails.length > 0 ? (
                  <Grid container spacing={1.5}>
                    {[...health.bridgeDetails]
                      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))
                      .map((bridge, idx) => (
                        <Grid key={bridge.id} size={{ xs: 12, sm: 6, md: 4 }}>
                          <BridgeMiniCard
                            bridge={bridge}
                            order={idx + 1}
                            onClick={() =>
                              navigate(navigation.bridge(bridge.id))
                            }
                          />
                        </Grid>
                      ))}
                  </Grid>
                ) : (
                  <Card variant="outlined">
                    <CardContent sx={{ textAlign: "center", py: 4 }}>
                      <Typography color="text.secondary">
                        {t("dashboard.noBridgesHint")}
                      </Typography>
                    </CardContent>
                  </Card>
                )}
              </>
            )}

            {widgetId === "quickNav" && (
              <>
                <Typography variant="h6" sx={{ mb: 2 }}>
                  {t("dashboard.quickNavigation")}
                </Typography>
                <Grid container spacing={1.5}>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("nav.bridges")}
                      icon={<HubIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.bridges)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("dashboard.areaSetup")}
                      icon={<MapIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.areaSetup)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("nav.devices")}
                      icon={<DevicesIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.devices)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("nav.networkMap")}
                      icon={<AccountTreeIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.networkMap)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("nav.health")}
                      icon={<MonitorHeartIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.health)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("dashboard.startupOrder")}
                      icon={<RocketLaunchIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.startup)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("dashboard.lockCredentials")}
                      icon={<LockIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.lockCredentials)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("dashboard.filterReference")}
                      icon={<LabelIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.labels)}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 6, md: 4 }}>
                    <NavCard
                      title={t("nav.settings")}
                      icon={<SettingsIcon sx={{ fontSize: 20 }} />}
                      onClick={() => navigate(navigation.settings)}
                    />
                  </Grid>
                </Grid>
              </>
            )}
          </Box>
        ))}

      <ConfirmDialog
        open={confirmAction === "stop"}
        title={t("bridge.confirmStopAllTitle")}
        message={t("bridge.confirmStopAllMessage")}
        confirmLabel={t("common.stopAll")}
        cancelLabel={t("common.cancel")}
        confirmColor="error"
        onConfirm={() => handleBulkAction("stop")}
        onCancel={() => setConfirmAction(null)}
      />
      <ConfirmDialog
        open={confirmAction === "restart"}
        title={t("bridge.confirmRestartAllTitle")}
        message={t("bridge.confirmRestartAllMessage")}
        confirmLabel={t("common.restartAll")}
        cancelLabel={t("common.cancel")}
        confirmColor="warning"
        onConfirm={() => handleBulkAction("restart")}
        onCancel={() => setConfirmAction(null)}
      />

      <DashboardCustomizeDialog
        open={customizeOpen}
        config={widgets.config}
        onToggle={widgets.toggleWidget}
        onMove={widgets.moveWidget}
        onReset={widgets.resetToDefaults}
        onClose={() => setCustomizeOpen(false)}
      />

      <BridgeWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onComplete={() => {
          dispatch(loadBridges());
          fetchHealth();
        }}
      />
    </Box>
  );
};

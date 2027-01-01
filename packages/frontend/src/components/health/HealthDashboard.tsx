import {
  type BridgeFabric,
  type EntityNames,
  IGNORED_CONTROLLER_LABEL_MAX_LENGTH,
  type IgnoredController,
} from "@home-assistant-matter-hub/common";
import ArrowDownwardIcon from "@mui/icons-material/ArrowDownward";
import ArrowUpwardIcon from "@mui/icons-material/ArrowUpward";
import AutorenewIcon from "@mui/icons-material/Autorenew";
import BugReportIcon from "@mui/icons-material/BugReport";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import DevicesIcon from "@mui/icons-material/Devices";
import ErrorIcon from "@mui/icons-material/Error";
import MemoryIcon from "@mui/icons-material/Memory";
import RefreshIcon from "@mui/icons-material/Refresh";
import SortIcon from "@mui/icons-material/Sort";
import WarningIcon from "@mui/icons-material/Warning";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import FormControl from "@mui/material/FormControl";
import Grid from "@mui/material/Grid";
import IconButton from "@mui/material/IconButton";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { assertOk } from "../../api/fetch-utils.ts";
import {
  addIgnoredController,
  fetchIgnoredControllers,
  removeIgnoredController,
} from "../../api/settings.ts";
import { timeAgo } from "../../time.ts";
import { bridgeStatusMessage } from "../bridge/bridge-status-message.ts";
import { PairingRefusedAlert } from "../bridge/PairingRefusedAlert.tsx";
import { EntityContext, entityLabel } from "../endpoints/EndpointName.tsx";
import { FabricIcon } from "../fabric/FabricIcon.tsx";
import { getVendorName } from "../fabric/vendor-names.ts";
import { ConfirmDialog } from "../misc/ConfirmDialog.tsx";
import { useNotifications } from "../notifications/use-notifications.ts";
import { FabricHealthCard } from "./FabricHealthCard.tsx";
import {
  type FabricController,
  type IgnoredPeerInput,
  isLastWorkingController,
  type LastCommandInput,
  summarizeFabricControllers,
} from "./fabric-health.ts";

type SortField = "name" | "priority";
type SortDirection = "asc" | "desc";

interface BridgeHealthInfo {
  id: string;
  name: string;
  status: string;
  statusReason?: string;
  port: number;
  priority?: number;
  deviceCount: number;
  fabricCount: number;
  fabrics: Array<{
    fabricIndex: number;
    fabricId: number;
    nodeId: number;
    rootNodeId: number;
    label: string;
    rootVendorId: number;
  }>;
  failedEntityCount: number;
  pairingRefusedAt?: string;
  controllerWarnings?: Array<
    EntityNames & {
      entityId: string;
      deviceTypeId: number;
      controller: string;
      controllerLabel: string;
      note?: string;
    }
  >;
  entityDiagnostics?: Array<
    EntityNames & {
      entityId: string;
      deviceTypeId?: number;
      status: "ok" | "failed" | "limited";
      reason?: string;
      failedAt?: string;
      unsupportedBy?: Array<{
        controller: string;
        controllerLabel: string;
        note?: string;
      }>;
    }
  >;
  connectivity?: {
    totalSessions: number;
    totalSubscriptions: number;
    sessions: Array<{
      id: number;
      peerNodeId: string;
      fabricIndex: number | null;
      compressedFabricId?: string | null;
      peerAddress?: string | null;
      subscriptionCount: number;
      subscriptions?: Array<{
        scope: "wildcard" | "endpoint-specific" | "unknown";
        endpointIds: number[];
      }>;
      lastActiveMsAgo?: number | null;
      isPeerActive?: boolean;
    }>;
    fabricSummary?: Array<{
      fabricIndex: number;
      sessions: number;
      subscriptions: number;
    }>;
    ignoredPeers?: IgnoredPeerInput[];
    lastCommands?: LastCommandInput[];
  };
}

interface DetailedHealthStatus {
  status: "healthy" | "degraded" | "unhealthy";
  version: string;
  uptime: number;
  timestamp: string;
  services: {
    homeAssistant: { connected: boolean };
    bridges: {
      total: number;
      running: number;
      stopped: number;
      failed: number;
    };
  };
  bridgeDetails: BridgeHealthInfo[];
  recovery: {
    enabled: boolean;
    lastRecoveryAttempt?: string;
    recoveryCount: number;
    history?: Array<{
      timestamp: string;
      bridgeId: string;
      bridgeName: string;
      outcome: "success" | "failed";
    }>;
  };
}

const formatUptime = (seconds: number): string => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
};

export interface HealthDashboardProps {
  sortField?: SortField;
  sortDirection?: SortDirection;
  onSortFieldChange?: (field: SortField) => void;
  onSortDirectionChange?: (dir: SortDirection) => void;
}

export function HealthDashboard(props: HealthDashboardProps = {}) {
  const { t } = useTranslation();
  const notifications = useNotifications();
  const [health, setHealth] = useState<DetailedHealthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [internalSortField, setInternalSortField] = useState<SortField>("name");
  const [internalSortDirection, setInternalSortDirection] =
    useState<SortDirection>("asc");

  const sortField = props.sortField ?? internalSortField;
  const sortDirection = props.sortDirection ?? internalSortDirection;
  const setSortField = props.onSortFieldChange ?? setInternalSortField;
  const setSortDirection =
    props.onSortDirectionChange ?? setInternalSortDirection;

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch("api/health/detailed");
      if (res.ok) {
        const data = (await res.json()) as DetailedHealthStatus;
        setHealth(data);
        setError(null);
      } else {
        await assertOk(res, "Request failed").catch((e: Error) =>
          setError(`${t("health.fetchFailed")}: ${e.message}`),
        );
      }
    } catch {
      setError(t("health.connectionError"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchHealth();
    const interval = setInterval(fetchHealth, 10000);
    return () => clearInterval(interval);
  }, [fetchHealth]);

  // Controllers the bridges turn away (#565). Undefined until loaded, the
  // per-controller rows stay hidden until then. Reloaded with every health
  // poll, so a change from another tab shows up.
  const [ignoreList, setIgnoreList] = useState<IgnoredController[]>();
  const [ignoreSaving, setIgnoreSaving] = useState(false);
  const [ignoreListFailed, setIgnoreListFailed] = useState(false);
  const [pendingIgnore, setPendingIgnore] = useState<FabricController | null>(
    null,
  );
  const [ignoreName, setIgnoreName] = useState("");
  // a poll that started before a change must not revert its result
  const ignoreRequest = useRef(0);

  const loadIgnoreList = useCallback(() => {
    const request = ++ignoreRequest.current;
    fetchIgnoredControllers()
      .then((list) => {
        if (request !== ignoreRequest.current) return;
        setIgnoreList(list);
        setIgnoreListFailed(false);
      })
      .catch(() => {
        if (request !== ignoreRequest.current) return;
        setIgnoreListFailed(true);
      });
  }, []);

  useEffect(() => {
    loadIgnoreList();
    const interval = setInterval(loadIgnoreList, 10000);
    return () => clearInterval(interval);
  }, [loadIgnoreList]);

  const changeIgnoreList = async (
    change: () => Promise<IgnoredController[]>,
  ) => {
    setIgnoreSaving(true);
    try {
      const list = await change();
      ignoreRequest.current++;
      setIgnoreList(list);
      setIgnoreListFailed(false);
      notifications.show({
        message: t("health.ignoreSaved"),
        severity: "success",
      });
    } catch {
      notifications.show({
        message: t("health.ignoreSaveFailed"),
        severity: "error",
      });
      loadIgnoreList();
    } finally {
      setIgnoreSaving(false);
    }
    fetchHealth();
  };

  const askIgnore = (c: FabricController) => {
    setIgnoreName("");
    setPendingIgnore(c);
  };

  const confirmIgnore = () => {
    const c = pendingIgnore;
    setPendingIgnore(null);
    if (!c?.compressedFabricId) return;
    // no name falls back to the node id, an IP is no stable name
    const label = ignoreName.trim();
    const compressedFabricId = c.compressedFabricId;
    void changeIgnoreList(() =>
      addIgnoredController({
        compressedFabricId,
        nodeId: c.nodeId,
        ...(label ? { label } : {}),
      }),
    );
  };

  const unignore = (compressedFabricId: string, nodeId: string) => {
    void changeIgnoreList(() =>
      removeIgnoredController(compressedFabricId, nodeId),
    );
  };

  const handleDiagnosticExport = useCallback(async () => {
    try {
      const res = await fetch("api/diagnostic/export");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const disposition = res.headers.get("Content-Disposition");
      const filename =
        disposition?.match(/filename="(.+)"/)?.[1] ??
        `hamh-diagnostic-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      notifications.show({
        message: t("health.exportFailed"),
        severity: "error",
      });
    }
  }, [notifications, t]);

  const handleRestart = async (bridge: BridgeHealthInfo) => {
    try {
      const res = await fetch(
        `api/matter/bridges/${bridge.id}/actions/restart`,
        { method: "POST" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      notifications.show({
        message: t("health.restarting", { name: bridge.name }),
        severity: "success",
      });
    } catch {
      notifications.show({
        message: t("health.restartFailed"),
        severity: "error",
      });
    }
    fetchHealth();
  };

  if (loading) {
    return (
      <Box display="flex" justifyContent="center" p={4}>
        <CircularProgress />
      </Box>
    );
  }

  if (!health) {
    return <Alert severity="error">{error ?? t("health.unableToLoad")}</Alert>;
  }

  // every controller the bridges see, to tell whether the one about to be
  // ignored is the last working one of its fabric
  const lastOfFabric =
    pendingIgnore !== null &&
    isLastWorkingController(
      pendingIgnore,
      health.bridgeDetails.flatMap((b) =>
        b.connectivity
          ? b.fabrics.flatMap((f) =>
              summarizeFabricControllers(
                f.fabricIndex,
                b.connectivity?.sessions ?? [],
                b.connectivity?.ignoredPeers ?? [],
                ignoreList ?? [],
              ),
            )
          : [],
      ),
    );

  const statusIcon =
    health.status === "healthy" ? (
      <CheckCircleIcon color="success" />
    ) : health.status === "degraded" ? (
      <WarningIcon color="warning" />
    ) : (
      <ErrorIcon color="error" />
    );

  const statusLabels = {
    healthy: t("health.statusHealthy"),
    degraded: t("health.statusDegraded"),
    unhealthy: t("health.statusUnhealthy"),
  };

  return (
    <Box>
      <Box
        display="flex"
        alignItems="center"
        justifyContent="space-between"
        flexWrap="wrap"
        gap={1}
        mb={2}
      >
        <Box display="flex" alignItems="center" gap={1}>
          {statusIcon}
          <Typography variant="h5" component="h1">
            {t("health.systemHealth")}
          </Typography>
          <Chip
            label={statusLabels[health.status] ?? health.status}
            color={
              health.status === "healthy"
                ? "success"
                : health.status === "degraded"
                  ? "warning"
                  : "error"
            }
            size="small"
          />
        </Box>
        <Box display="flex" alignItems="center" gap={1}>
          <Button
            variant="outlined"
            size="small"
            startIcon={<BugReportIcon />}
            onClick={handleDiagnosticExport}
            sx={{ whiteSpace: "nowrap" }}
          >
            {t("health.exportDiagnostic")}
          </Button>
          <Tooltip title={t("common.refresh")}>
            <IconButton
              onClick={fetchHealth}
              aria-label={t("health.refreshHealth")}
            >
              <RefreshIcon />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      {error && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}

      {ignoreListFailed && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {t("health.ignoreListFailed")}
        </Alert>
      )}

      <Grid container spacing={2}>
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography variant="subtitle2" color="text.secondary">
              {t("health.version")}
            </Typography>
            <Typography variant="h6">{health.version}</Typography>
          </Paper>
        </Grid>
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography variant="subtitle2" color="text.secondary">
              {t("health.uptime")}
            </Typography>
            <Typography variant="h6">{formatUptime(health.uptime)}</Typography>
          </Paper>
        </Grid>
        <Grid size={{ xs: 12, md: 4 }}>
          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography variant="subtitle2" color="text.secondary">
              {t("health.homeAssistant")}
            </Typography>
            <Chip
              label={
                health.services.homeAssistant.connected
                  ? t("health.connected")
                  : t("health.disconnected")
              }
              color={
                health.services.homeAssistant.connected ? "success" : "error"
              }
              size="small"
            />
          </Paper>
        </Grid>
      </Grid>

      <Divider sx={{ my: 3 }} />

      <Box
        display="flex"
        alignItems="center"
        justifyContent="space-between"
        mb={2}
        flexWrap="wrap"
        gap={1}
      >
        <Box display="flex" alignItems="center" gap={1}>
          <MemoryIcon />
          <Typography variant="h6">{t("health.bridgeStatus")}</Typography>
          <Chip
            label={t("dashboard.bridgeStatusRunning", {
              running: `${health.services.bridges.running}/${health.services.bridges.total}`,
            })}
            size="small"
            variant="outlined"
          />
        </Box>
        <Box display="flex" alignItems="center" gap={1}>
          <SortIcon fontSize="small" color="action" />
          <FormControl size="small" sx={{ minWidth: 120 }}>
            <InputLabel>{t("health.sortBy")}</InputLabel>
            <Select
              value={sortField}
              label={t("health.sortBy")}
              onChange={(e) => setSortField(e.target.value as SortField)}
            >
              <MenuItem value="name">{t("common.name")}</MenuItem>
              <MenuItem value="priority">{t("startup.title")}</MenuItem>
            </Select>
          </FormControl>
          <Tooltip
            title={
              sortDirection === "asc"
                ? t("health.ascending")
                : t("health.descending")
            }
          >
            <IconButton
              size="small"
              onClick={() =>
                setSortDirection(sortDirection === "asc" ? "desc" : "asc")
              }
              aria-label={
                sortDirection === "asc"
                  ? t("health.ascending")
                  : t("health.descending")
              }
            >
              {sortDirection === "asc" ? (
                <ArrowUpwardIcon fontSize="small" />
              ) : (
                <ArrowDownwardIcon fontSize="small" />
              )}
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      {ignoreList && ignoreList.length > 0 && (
        <Alert severity="info" sx={{ mb: 2 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {t("health.ignoredControllers")} ({ignoreList.length})
          </Typography>
          {ignoreList.map((c) => (
            <Box
              key={`${c.compressedFabricId}:${c.nodeId}`}
              display="flex"
              alignItems="center"
              flexWrap="wrap"
              gap={1}
            >
              <Typography variant="caption" color="text.secondary">
                {c.label ? `${c.label} | ` : ""}
                {t("health.controllerNode", { nodeId: c.nodeId })} |{" "}
                {t("health.compressedFabricId")}: {c.compressedFabricId}
              </Typography>
              <Button
                size="small"
                disabled={ignoreSaving || ignoreListFailed}
                aria-label={`${t("health.stopIgnoring")} ${c.label ?? c.nodeId}`}
                onClick={() => unignore(c.compressedFabricId, c.nodeId)}
              >
                {t("health.stopIgnoring")}
              </Button>
            </Box>
          ))}
        </Alert>
      )}

      <Grid container spacing={2} alignItems="stretch">
        {[...health.bridgeDetails]
          .sort((a, b) => {
            let cmp = 0;
            if (sortField === "name") {
              cmp = a.name.localeCompare(b.name);
            } else {
              cmp = (a.priority ?? 100) - (b.priority ?? 100);
            }
            return sortDirection === "asc" ? cmp : -cmp;
          })
          .map((bridge) => (
            <Grid
              size={{ xs: 12, sm: 6, md: 6, lg: 4, xl: 3 }}
              key={bridge.id}
              sx={{ display: "flex" }}
            >
              <Card
                variant="outlined"
                sx={{
                  width: "100%",
                  height: "100%",
                  minWidth: 280,
                  maxWidth: 480,
                  display: "flex",
                  flexDirection: "column",
                  borderColor:
                    bridge.status === "running"
                      ? "success.main"
                      : bridge.status === "failed"
                        ? "error.main"
                        : "warning.main",
                }}
              >
                <CardContent
                  sx={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    p: 2,
                    "&:last-child": { pb: 2 },
                  }}
                >
                  <Box
                    display="flex"
                    justifyContent="space-between"
                    alignItems="flex-start"
                    flexShrink={0}
                  >
                    <Box
                      display="flex"
                      alignItems="center"
                      gap={1}
                      minWidth={0}
                    >
                      <DevicesIcon />
                      <Typography
                        variant="subtitle1"
                        fontWeight="bold"
                        noWrap
                        title={bridge.name}
                      >
                        {bridge.name}
                      </Typography>
                    </Box>
                    <Box
                      display="flex"
                      alignItems="center"
                      gap={0.5}
                      flexShrink={0}
                    >
                      <Chip
                        label={t(`common.${bridge.status}`, {
                          defaultValue: bridge.status,
                        })}
                        color={
                          bridge.status === "running"
                            ? "success"
                            : bridge.status === "failed"
                              ? "error"
                              : "warning"
                        }
                        size="small"
                      />
                      {bridge.status === "failed" && (
                        <Tooltip title={t("bridge.restart")}>
                          <IconButton
                            size="small"
                            aria-label={t("bridge.restart")}
                            onClick={() => handleRestart(bridge)}
                          >
                            <AutorenewIcon />
                          </IconButton>
                        </Tooltip>
                      )}
                    </Box>
                  </Box>

                  {bridge.statusReason && (
                    <Typography
                      variant="body2"
                      color="error"
                      sx={{ mt: 1, flexShrink: 0 }}
                    >
                      {bridgeStatusMessage(bridge.statusReason, t)}
                    </Typography>
                  )}

                  <Box sx={{ mt: "auto", pt: 1, flexShrink: 0 }}>
                    <Box
                      display="flex"
                      flexWrap="wrap"
                      gap={0.5}
                      alignItems="center"
                    >
                      <Chip
                        label={`${t("common.port")} ${bridge.port}`}
                        size="small"
                        variant="outlined"
                        color="default"
                      />
                      <Chip
                        label={t("dashboard.deviceCount", {
                          count: bridge.deviceCount,
                        })}
                        size="small"
                        variant="outlined"
                        color="default"
                      />
                      <Chip
                        label={t("dashboard.fabricCount", {
                          count: bridge.fabricCount,
                        })}
                        size="small"
                        variant="outlined"
                        color="default"
                      />
                      {bridge.failedEntityCount > 0 && (
                        <Chip
                          label={t("dashboard.devicesFailed", {
                            count: bridge.failedEntityCount,
                          })}
                          color="error"
                          size="small"
                        />
                      )}
                    </Box>
                  </Box>

                  {bridge.connectivity && bridge.status === "running" && (
                    <Box sx={{ mt: 1, flexShrink: 0 }}>
                      <Typography variant="caption" color="text.secondary">
                        {t("health.sessions")}:{" "}
                        {bridge.connectivity.totalSessions} |{" "}
                        {t("health.subscriptions")}:{" "}
                        {bridge.connectivity.totalSubscriptions}
                        {bridge.connectivity.fabricSummary &&
                          bridge.connectivity.fabricSummary.length > 1 &&
                          ` (${bridge.connectivity.fabricSummary.length} ${t("health.fabrics")})`}
                      </Typography>
                    </Box>
                  )}

                  {bridge.fabrics.length > 0 && (
                    <Box sx={{ mt: 1, flexShrink: 0 }}>
                      <Typography variant="caption" color="text.secondary">
                        {t("health.connectedTo")}:
                      </Typography>
                      <Box display="flex" gap={0.5} flexWrap="wrap" mt={0.5}>
                        {bridge.fabrics.map((fabric) => (
                          <Tooltip
                            key={fabric.fabricIndex}
                            title={
                              <Box sx={{ fontSize: "0.75rem" }}>
                                <div>
                                  {t("health.fabricIndex", {
                                    index: fabric.fabricIndex,
                                  })}
                                </div>
                                <div>
                                  {t("health.vendor")}:{" "}
                                  {getVendorName(fabric.rootVendorId)} (0x
                                  {fabric.rootVendorId
                                    .toString(16)
                                    .toUpperCase()
                                    .padStart(4, "0")}
                                  )
                                </div>
                                <div>
                                  {t("health.fabricId")}: {fabric.fabricId}
                                </div>
                                <div>
                                  {t("health.nodeId")}: {fabric.nodeId}
                                </div>
                                <div>
                                  {t("health.rootNodeId")}: {fabric.rootNodeId}
                                </div>
                              </Box>
                            }
                          >
                            <Chip
                              icon={
                                <FabricIcon
                                  fabric={fabric as unknown as BridgeFabric}
                                />
                              }
                              label={
                                fabric.label ||
                                getVendorName(fabric.rootVendorId)
                              }
                              size="small"
                              variant="outlined"
                            />
                          </Tooltip>
                        ))}
                      </Box>
                    </Box>
                  )}

                  {bridge.connectivity && bridge.status === "running" && (
                    <Box sx={{ mt: 1, flexShrink: 0 }}>
                      <FabricHealthCard
                        fabrics={bridge.fabrics}
                        sessions={bridge.connectivity.sessions}
                        ignoredPeers={bridge.connectivity.ignoredPeers}
                        lastCommands={bridge.connectivity.lastCommands}
                        ignoreList={ignoreList}
                        onIgnore={askIgnore}
                        busy={ignoreSaving || ignoreListFailed}
                        onUnignore={(c) => {
                          if (c.compressedFabricId) {
                            unignore(c.compressedFabricId, c.nodeId);
                          }
                        }}
                      />
                    </Box>
                  )}

                  <PairingRefusedAlert
                    at={bridge.pairingRefusedAt}
                    sx={{ mt: 1, flexShrink: 0, py: 0 }}
                  />

                  {(() => {
                    const failed = (bridge.entityDiagnostics ?? []).filter(
                      (d) => d.status === "failed",
                    );
                    return failed.length > 0 ? (
                      <Alert
                        severity="error"
                        sx={{ mt: 1, flexShrink: 0, py: 0 }}
                      >
                        <Typography variant="caption" component="div">
                          {t("health.failedDevicesTitle")} ({failed.length})
                        </Typography>
                        <Box sx={{ maxHeight: 160, overflowY: "auto" }}>
                          {failed.map((d) => (
                            <Box
                              key={d.entityId}
                              sx={{ overflowWrap: "anywhere" }}
                            >
                              <Typography
                                variant="caption"
                                component="div"
                                color="text.secondary"
                              >
                                {entityLabel(d.entityId, d.name)}
                                {d.reason ? `: ${d.reason}` : ""}
                                {d.failedAt ? ` (${timeAgo(d.failedAt)})` : ""}
                              </Typography>
                              <EntityContext
                                name={d.name}
                                deviceName={d.deviceName}
                                areaName={d.areaName}
                              />
                            </Box>
                          ))}
                        </Box>
                      </Alert>
                    ) : null;
                  })()}
                  {bridge.controllerWarnings &&
                    bridge.controllerWarnings.length > 0 && (
                      <Alert
                        severity="warning"
                        sx={{ mt: 1, flexShrink: 0, py: 0 }}
                      >
                        <Typography variant="caption" component="div">
                          {t(
                            "health.controllerWarningsTitle",
                            "Some devices may not show up in a connected controller:",
                          )}{" "}
                          ({bridge.controllerWarnings.length})
                        </Typography>
                        <Box sx={{ maxHeight: 160, overflowY: "auto" }}>
                          {bridge.controllerWarnings.map((w) => (
                            <Box
                              key={`${w.entityId}:${w.deviceTypeId}:${w.controller}`}
                            >
                              <Typography
                                variant="caption"
                                component="div"
                                color="text.secondary"
                              >
                                {t("health.controllerWarningEntry", {
                                  entityId: entityLabel(w.entityId, w.name),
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
                    )}
                </CardContent>
              </Card>
            </Grid>
          ))}
      </Grid>

      {health.recovery.enabled && (
        <>
          <Divider sx={{ my: 3 }} />
          <Box display="flex" alignItems="center" gap={1} mb={1}>
            <AutorenewIcon />
            <Typography variant="h6">{t("health.autoRecovery")}</Typography>
            <Chip label={t("common.enabled")} color="success" size="small" />
          </Box>
          <Typography variant="body2" color="text.secondary">
            {t("health.recoveryAttempts")}: {health.recovery.recoveryCount}
            {health.recovery.lastRecoveryAttempt &&
              ` | ${t("health.lastAttempt")}: ${new Date(health.recovery.lastRecoveryAttempt).toLocaleString()}`}
          </Typography>
          {health.recovery.history && health.recovery.history.length > 0 && (
            <Box sx={{ mt: 1 }}>
              {[...health.recovery.history].reverse().map((h, i) => (
                <Typography
                  key={`${h.timestamp}:${h.bridgeId}:${i}`}
                  variant="caption"
                  component="div"
                  color="text.secondary"
                >
                  {timeAgo(h.timestamp)}: {h.bridgeName} (
                  {h.outcome === "success"
                    ? t("health.recoverySucceeded")
                    : t("common.failed")}
                  )
                </Typography>
              ))}
            </Box>
          )}
        </>
      )}

      <ConfirmDialog
        open={pendingIgnore !== null}
        title={t("health.ignoreControllerTitle")}
        message={t("health.ignoreControllerMessage", {
          nodeId: pendingIgnore?.nodeId ?? "",
          address: pendingIgnore?.peerAddress ?? "?",
        })}
        confirmLabel={t("health.ignoreController")}
        confirmColor="warning"
        onConfirm={confirmIgnore}
        onCancel={() => setPendingIgnore(null)}
      >
        {lastOfFabric && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {t("health.ignoreLastController")}
          </Alert>
        )}
        <TextField
          label={t("health.ignoreName")}
          placeholder={t("health.controllerNode", {
            nodeId: pendingIgnore?.nodeId ?? "",
          })}
          value={ignoreName}
          onChange={(e) => setIgnoreName(e.target.value)}
          slotProps={{
            htmlInput: { maxLength: IGNORED_CONTROLLER_LABEL_MAX_LENGTH },
          }}
          size="small"
          fullWidth
          sx={{ mt: 2 }}
        />
      </ConfirmDialog>
    </Box>
  );
}

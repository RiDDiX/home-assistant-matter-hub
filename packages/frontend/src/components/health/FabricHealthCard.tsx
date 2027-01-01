import type { IgnoredController } from "@home-assistant-matter-hub/common";
import BlockIcon from "@mui/icons-material/Block";
import HubIcon from "@mui/icons-material/Hub";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { useTranslation } from "react-i18next";
import { ageParts } from "../../time.ts";
import { getVendorName } from "../fabric/vendor-names.ts";
import {
  type ControllerSessionInput,
  type FabricController,
  type FabricInput,
  type IgnoredPeerInput,
  type LastCommandInput,
  newestCommandMsAgo,
  summarizeFabricControllers,
  summarizeFabricHealth,
} from "./fabric-health.ts";

const lastCommandKeys = {
  s: "health.lastCommandSeconds",
  m: "health.lastCommandMinutes",
  h: "health.lastCommandHours",
  d: "health.lastCommandDays",
};

export function FabricHealthCard({
  fabrics,
  sessions,
  ignoredPeers = [],
  lastCommands = [],
  ignoreList,
  onIgnore,
  onUnignore,
  busy = false,
}: {
  fabrics: FabricInput[];
  sessions: ControllerSessionInput[];
  ignoredPeers?: IgnoredPeerInput[];
  lastCommands?: LastCommandInput[];
  // the controller list (#565) shows once the ignore list is known
  ignoreList?: IgnoredController[];
  onIgnore?: (controller: FabricController) => void;
  onUnignore?: (controller: FabricController) => void;
  // a change of the ignore list is being saved
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const rows = summarizeFabricHealth(fabrics, sessions);
  if (rows.length === 0) {
    return null;
  }
  const commandText = (msAgo: number | null) => {
    if (msAgo === null) return t("health.noCommand");
    const { unit, count } = ageParts(msAgo);
    return t(lastCommandKeys[unit], { count });
  };
  return (
    <Card variant="outlined">
      <CardContent>
        <Box display="flex" alignItems="center" gap={1} mb={1.5}>
          <HubIcon fontSize="small" color="action" />
          <Typography variant="h6">{t("health.fabricHealth")}</Typography>
        </Box>
        <Stack spacing={1}>
          {rows.map((f) => {
            const status = !f.connected
              ? { label: t("health.offline"), color: "default" as const }
              : f.stale
                ? { label: t("health.stale"), color: "warning" as const }
                : { label: t("health.connected"), color: "success" as const };
            const scopeText =
              f.subscriptionScope == null
                ? null
                : f.subscriptionScope.kind === "wildcard"
                  ? t("health.scopeWildcard")
                  : f.subscriptionScope.kind === "unknown"
                    ? t("health.scopeUnknown")
                    : t("health.scopeEndpoints", {
                        endpoints: f.subscriptionScope.endpointIds.join(", "),
                      });
            const controllers = ignoreList
              ? summarizeFabricControllers(
                  f.fabricIndex,
                  sessions,
                  ignoredPeers,
                  ignoreList,
                )
              : [];
            const commandMsAgo = newestCommandMsAgo(
              lastCommands,
              f.fabricIndex,
            );
            // what an ignored controller sends does reach HAMH
            const turnsAway = ignoredPeers.some(
              (p) => p.fabricIndex === f.fabricIndex,
            );
            return (
              <Box key={f.fabricIndex}>
                <Box display="flex" alignItems="center" flexWrap="wrap" gap={1}>
                  <Chip
                    size="small"
                    color={status.color}
                    label={status.label}
                    sx={{ minWidth: 88 }}
                  />
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {getVendorName(f.rootVendorId)}
                    {f.label ? ` (${f.label})` : ""}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {t("health.subscriptions")}: {f.subscriptions}
                    {f.lastActiveMsAgo != null
                      ? ` | ${t("health.lastActiveAgo", {
                          seconds: Math.round(f.lastActiveMsAgo / 1000),
                        })}`
                      : ""}
                    {scopeText ? ` | ${scopeText}` : ""}
                  </Typography>
                </Box>
                <Typography variant="body2" sx={{ mt: 0.5 }}>
                  {commandText(commandMsAgo)}
                </Typography>
                {commandMsAgo === null && !turnsAway && (
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    display="block"
                  >
                    {t("health.noCommandHint")}
                  </Typography>
                )}
                {controllers.length > 0 && (
                  <Stack spacing={0.25} sx={{ pl: 1, mt: 0.5 }}>
                    {controllers.map((c) => (
                      <Box
                        key={c.nodeId}
                        display="flex"
                        alignItems="center"
                        flexWrap="wrap"
                        gap={1}
                      >
                        <Typography variant="caption" color="text.secondary">
                          {c.label ? `${c.label} | ` : ""}
                          {t("health.controllerNode", { nodeId: c.nodeId })}
                          {c.peerAddress ? ` | ${c.peerAddress}` : ""}
                          {c.ignored
                            ? ""
                            : ` | ${t("health.subscriptions")}: ${c.subscriptions} | ${commandText(
                                newestCommandMsAgo(
                                  lastCommands,
                                  f.fabricIndex,
                                  c.nodeId,
                                ),
                              )}`}
                        </Typography>
                        {c.ignored ? (
                          <>
                            <Chip
                              size="small"
                              variant="outlined"
                              label={t("health.ignored")}
                            />
                            {onUnignore && (
                              <Button
                                size="small"
                                disabled={busy}
                                aria-label={`${t("health.stopIgnoring")} ${c.label ?? c.nodeId}`}
                                onClick={() => onUnignore(c)}
                              >
                                {t("health.stopIgnoring")}
                              </Button>
                            )}
                          </>
                        ) : (
                          c.compressedFabricId &&
                          onIgnore && (
                            <Tooltip title={t("health.ignoreController")}>
                              <IconButton
                                size="small"
                                disabled={busy}
                                aria-label={t("health.ignoreController")}
                                onClick={() => onIgnore(c)}
                              >
                                <BlockIcon fontSize="small" />
                              </IconButton>
                            </Tooltip>
                          )
                        )}
                      </Box>
                    ))}
                  </Stack>
                )}
              </Box>
            );
          })}
        </Stack>
      </CardContent>
    </Card>
  );
}

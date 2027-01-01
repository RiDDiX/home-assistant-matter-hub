import {
  type EntityNames,
  MAX_SERVER_MODE_DEVICES,
} from "@home-assistant-matter-hub/common";
import PreviewIcon from "@mui/icons-material/Preview";
import RocketLaunchIcon from "@mui/icons-material/RocketLaunch";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Collapse from "@mui/material/Collapse";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemText from "@mui/material/ListItemText";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EntityContext } from "../endpoints/EndpointName.tsx";

interface FilterPreviewProps {
  filter: {
    include: Array<{ type: string; value: string }>;
    exclude: Array<{ type: string; value: string }>;
    includeMode?: string;
  };
  includeHiddenEntities?: boolean;
  // so the rows carry the names the cards show
  preferEntityAlias?: boolean;
  bridgeId?: string;
  // swaps the hint to turn it on for its device limit
  serverMode?: boolean;
}

interface PreviewResult {
  total: number;
  domains: Record<string, number>;
  entities: Array<
    EntityNames & {
      entity_id: string;
      friendly_name?: string;
      domain: string;
    }
  >;
  truncated: boolean;
}

const domainToMatterType: Record<string, string> = {
  light: "Light",
  switch: "On/Off Plug-in Unit",
  lock: "Door Lock",
  fan: "Fan",
  binary_sensor: "Sensor",
  sensor: "Sensor",
  cover: "Window Covering",
  climate: "Thermostat",
  media_player: "Speaker / Video Player",
  vacuum: "Robot Vacuum Cleaner",
  humidifier: "Humidifier",
  lawn_mower: "Robotic Lawn Mower",
  valve: "Water Valve",
  alarm_control_panel: "On/Off Plug-in Unit",
  event: "Generic Switch",
  button: "Generic Switch",
  input_button: "Generic Switch",
  automation: "On/Off Switch",
  script: "On/Off Switch",
  scene: "On/Off Switch",
  remote: "On/Off",
  water_heater: "Water Heater",
  input_boolean: "On/Off Plug-in Unit",
  select: "Mode Select",
  input_select: "Mode Select",
  siren: "On/Off Plug-in Unit",
  weather: "Sensor",
};

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function FilterPreview({
  filter,
  includeHiddenEntities,
  preferEntityAlias,
  bridgeId,
  serverMode,
}: FilterPreviewProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const filterJsonRef = useRef<string>("");
  const requestRef = useRef(0);

  const fetchPreview = useCallback(async () => {
    // a slow answer for an older filter must not replace the newer one
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("api/matter/filter-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...filter,
          includeHiddenEntities,
          preferEntityAlias,
          bridgeId,
        }),
      });

      const text = await response.text();
      if (request !== requestRef.current) return;
      const parsed = tryParseJson(text);

      if (!response.ok) {
        const errorMessage =
          typeof parsed === "object" && parsed !== null && "error" in parsed
            ? String((parsed as { error?: unknown }).error)
            : text || t("filterPreview.fetchFailed");
        throw new Error(errorMessage);
      }

      const data = (parsed ?? tryParseJson(text)) as PreviewResult;
      setResult(data);
      setExpanded(true);
    } catch (e) {
      if (request === requestRef.current) {
        setError(e instanceof Error ? e.message : t("common.unknown"));
        setResult(null);
      }
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [filter, includeHiddenEntities, preferEntityAlias, bridgeId, t]);

  // Auto-refresh when filter changes (debounced 800ms)
  useEffect(() => {
    const hasFilters =
      filter.include.length > 0 &&
      filter.include.some((f) => f.type && f.value);

    if (!hasFilters) {
      requestRef.current++;
      setLoading(false);
      setResult(null);
      setExpanded(false);
      filterJsonRef.current = "";
      return;
    }

    const newJson = JSON.stringify({ ...filter, includeHiddenEntities });
    if (newJson === filterJsonRef.current) return;
    // a request still running asked for the old filter
    requestRef.current++;
    filterJsonRef.current = "";

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      // only mark it fetched once the request really goes out, another edit
      // can cancel this timer
      filterJsonRef.current = newJson;
      fetchPreview();
    }, 800);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [filter, includeHiddenEntities, fetchPreview]);

  // counted server side, the entity list stops at 100
  const domainCounts = result?.domains ?? {};

  const warnings: { text: string; vacuum?: boolean }[] = [];
  if (result) {
    if (domainCounts.vacuum && !serverMode) {
      warnings.push({ text: t("filterPreview.vacuumHint"), vacuum: true });
    }
    if (serverMode && result.total > MAX_SERVER_MODE_DEVICES) {
      warnings.push({
        text: t("filterPreview.serverModeLimit", {
          max: MAX_SERVER_MODE_DEVICES,
        }),
      });
    }
    if (result.total > 50) {
      warnings.push({
        text: t("filterPreview.largeHint", { count: result.total }),
      });
    }
    const unsupportedDomains = Object.keys(domainCounts).filter(
      (d) => !domainToMatterType[d],
    );
    if (unsupportedDomains.length > 0) {
      warnings.push({
        text: t("filterPreview.unsupportedDomains", {
          domains: unsupportedDomains.join(", "),
        }),
      });
    }
  }

  return (
    <Box sx={{ mt: 2 }}>
      <Button
        variant="outlined"
        startIcon={loading ? <CircularProgress size={16} /> : <PreviewIcon />}
        onClick={fetchPreview}
        disabled={loading}
        size="small"
      >
        {loading ? t("filterPreview.loading") : t("filterPreview.preview")}
      </Button>

      {error && (
        <Alert severity="error" sx={{ mt: 1 }}>
          {error}
        </Alert>
      )}

      <Collapse in={expanded && result !== null}>
        {result && (
          <Box sx={{ mt: 2 }}>
            <Box display="flex" alignItems="center" gap={1} mb={1}>
              <Typography variant="subtitle1" fontWeight="bold">
                {t("filterPreview.matchCount", { count: result.total })}
              </Typography>
              {result.truncated && (
                <Chip
                  label={t("bridge.showingFirst", {
                    count: result.entities.length,
                  })}
                  size="small"
                  color="warning"
                  variant="outlined"
                />
              )}
            </Box>

            <Typography variant="body2" color="text.secondary" gutterBottom>
              {t("filterPreview.matchNote")}
            </Typography>

            {warnings.length > 0 && (
              <Stack spacing={0.5} sx={{ mb: 1.5 }}>
                {warnings.map((warning) => (
                  <Alert
                    key={warning.text}
                    severity="warning"
                    variant="outlined"
                    icon={
                      warning.vacuum ? (
                        <RocketLaunchIcon fontSize="small" />
                      ) : (
                        <WarningAmberIcon fontSize="small" />
                      )
                    }
                    sx={{ py: 0 }}
                  >
                    <Typography variant="caption">{warning.text}</Typography>
                  </Alert>
                ))}
              </Stack>
            )}

            <Box display="flex" gap={0.5} flexWrap="wrap" mb={2}>
              {Object.entries(domainCounts)
                .sort((a, b) => b[1] - a[1])
                .map(([domain, count]) => (
                  <Chip
                    key={domain}
                    label={`${domain}: ${count}${domainToMatterType[domain] ? ` (${domainToMatterType[domain]})` : ""}`}
                    size="small"
                    variant="outlined"
                    color={domainToMatterType[domain] ? "default" : "warning"}
                  />
                ))}
            </Box>

            <List
              dense
              sx={{
                maxHeight: 200,
                overflow: "auto",
                bgcolor: "background.paper",
                borderRadius: 1,
                border: 1,
                borderColor: "divider",
              }}
            >
              {result.entities.map((entity) => (
                <ListItem key={entity.entity_id} divider>
                  <ListItemText
                    primary={entity.name || entity.entity_id}
                    secondary={
                      <>
                        {`${entity.entity_id}${domainToMatterType[entity.domain] ? ` (${domainToMatterType[entity.domain]})` : ""}`}
                        <EntityContext
                          name={entity.name}
                          deviceName={entity.deviceName}
                          areaName={entity.areaName}
                        />
                      </>
                    }
                    primaryTypographyProps={{ variant: "body2" }}
                    secondaryTypographyProps={{
                      variant: "caption",
                      fontFamily: "monospace",
                    }}
                  />
                </ListItem>
              ))}
            </List>

            <Button
              size="small"
              onClick={() => setExpanded(false)}
              sx={{ mt: 1 }}
            >
              {t("filterPreview.hide")}
            </Button>
          </Box>
        )}
      </Collapse>
    </Box>
  );
}

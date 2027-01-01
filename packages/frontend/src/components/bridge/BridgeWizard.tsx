import {
  type BridgeDataWithMetadata,
  type BridgeFeatureFlags,
  type BridgeIconType,
  type BridgeTemplate,
  bridgeConfigSchema,
  type ControllerProfile,
  type CreateBridgeRequest,
  controllerProfiles,
  HomeAssistantMatcherType,
  isServerModeBridge,
  MAX_SERVER_MODE_DEVICES,
} from "@home-assistant-matter-hub/common";
import AddIcon from "@mui/icons-material/Add";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import CheckIcon from "@mui/icons-material/Check";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import DevicesIcon from "@mui/icons-material/Devices";
import QrCode2Icon from "@mui/icons-material/QrCode2";
import SettingsIcon from "@mui/icons-material/Settings";
import SmartToyIcon from "@mui/icons-material/SmartToy";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardActionArea from "@mui/material/CardActionArea";
import CardContent from "@mui/material/CardContent";
import Checkbox from "@mui/material/Checkbox";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Dialog from "@mui/material/Dialog";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControlLabel from "@mui/material/FormControlLabel";
import Grid from "@mui/material/Grid";
import List from "@mui/material/List";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Step from "@mui/material/Step";
import StepLabel from "@mui/material/StepLabel";
import Stepper from "@mui/material/Stepper";
import Switch from "@mui/material/Switch";
import type { Theme } from "@mui/material/styles";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import type { JSONSchema7 } from "json-schema";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { createBridge as apiCreateBridge } from "../../api/bridges.js";
import { fetchLabels, type HomeAssistantLabel } from "../../api/labels.js";
import { navigation } from "../../routes.tsx";
import { BridgeTemplateSelector } from "./BridgeTemplateSelector.js";
import { ControllerIcon } from "./ControllerIcon.tsx";
import { FilterPreview } from "./FilterPreview.tsx";
import { FilterValuePicker } from "./FilterValuePicker.tsx";
import { LabelFilterField } from "./LabelFilterField.js";
import { PreflightPanel } from "./PreflightPanel.js";
import {
  buildWizardFilter,
  type PickedValues,
  type WizardFilterType,
} from "./wizard-filter.js";

interface BridgeWizardProps {
  open: boolean;
  onClose: () => void;
  onComplete: () => void;
}

interface WizardBridge {
  name: string;
  port: number;
  serverMode: boolean;
  icon?: BridgeIconType;
}

const nothingPicked: PickedValues = { domain: [], area: [], label: [] };

const stepKeys = [
  "bridgeWizard.stepTemplate",
  "bridgeWizard.stepController",
  "bridgeWizard.stepBridgeInfo",
  "bridgeWizard.stepEntityFilter",
  "bridgeWizard.stepFeatureFlags",
  "bridgeWizard.stepReview",
];

interface FlagOption {
  key: keyof BridgeFeatureFlags;
  labelKey: string;
  descriptionKey: string;
}

const wizardFlags: FlagOption[] = [
  {
    key: "autoComposedDevices",
    labelKey: "bridgeWizard.autoCompose",
    descriptionKey: "bridgeWizard.autoComposeDescription",
  },
  {
    key: "autoForceSync",
    labelKey: "bridgeWizard.autoForceSyncFlag",
    descriptionKey: "bridgeWizard.autoForceSyncDescription",
  },
  {
    key: "coverSwapOpenClose",
    labelKey: "bridgeWizard.invertCover",
    descriptionKey: "bridgeWizard.invertCoverDescription",
  },
  {
    key: "includeHiddenEntities",
    labelKey: "bridgeWizard.includeHidden",
    descriptionKey: "bridgeWizard.includeHiddenDescription",
  },
];

const flagSchemas = (bridgeConfigSchema.properties?.featureFlags as JSONSchema7)
  ?.properties;

// Wizard flags have translated labels, the others fall back to the schema title.
function useFlagLabel() {
  const { t } = useTranslation();
  return (key: string) => {
    const option = wizardFlags.find((f) => f.key === key);
    if (option) {
      return t(option.labelKey);
    }
    return (flagSchemas?.[key] as JSONSchema7 | undefined)?.title ?? key;
  };
}

export function BridgeWizard({ open, onClose, onComplete }: BridgeWizardProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const flagLabel = useFlagLabel();
  const fullScreen = useMediaQuery((theme: Theme) =>
    theme.breakpoints.down("sm"),
  );
  const [activeStep, setActiveStep] = useState(0);
  const [loading, setLoading] = useState(false);
  const [bridges, setBridges] = useState<BridgeDataWithMetadata[]>([]);
  const [finished, setFinished] = useState(false);
  const [selectedTemplate, setSelectedTemplate] = useState<
    BridgeTemplate | undefined
  >();
  const [currentBridge, setCurrentBridge] = useState<WizardBridge>({
    name: "",
    port: 5540,
    serverMode: false,
  });
  const [useWildcard, setUseWildcard] = useState(true);
  const [entityPattern, setEntityPattern] = useState("*");
  const [excludePattern, setExcludePattern] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [selectedController, setSelectedController] = useState<
    ControllerProfile | undefined
  >();
  const [userFlags, setUserFlags] = useState<BridgeFeatureFlags>({});
  // derived so a deselected or switched profile leaves none of its flags behind
  const featureFlags: BridgeFeatureFlags = {
    ...selectedTemplate?.featureFlags,
    ...selectedController?.featureFlags,
    ...userFlags,
  };
  // the stored serverMode stays the user's choice, adaptive adds it on top
  const serverModeActive = isServerModeBridge({
    ...featureFlags,
    serverMode: currentBridge.serverMode,
  });
  // same bounds as the bridge config schema, an emptied field is NaN
  const portValid =
    Number.isInteger(currentBridge.port) &&
    currentBridge.port >= 1 &&
    currentBridge.port <= 65535;
  const [filterType, setFilterType] = useState<WizardFilterType>("pattern");
  const [picked, setPicked] = useState(nothingPicked);
  const [labels, setLabels] = useState<HomeAssistantLabel[]>([]);
  const [labelsLoading, setLabelsLoading] = useState(false);
  const [labelsLoaded, setLabelsLoaded] = useState(false);
  // memoized, the preview asks again when it changes
  const filter = useMemo(
    () =>
      buildWizardFilter({
        template: selectedTemplate,
        serverMode: serverModeActive,
        filterType,
        useWildcard,
        entityPattern,
        picked,
        excludePattern,
      }),
    [
      selectedTemplate,
      serverModeActive,
      filterType,
      useWildcard,
      entityPattern,
      picked,
      excludePattern,
    ],
  );

  const loadLabels = useCallback(async () => {
    setLabelsLoading(true);
    try {
      setLabels(await fetchLabels());
    } catch {
      setLabels([]);
    } finally {
      setLabelsLoading(false);
      setLabelsLoaded(true);
    }
  }, []);

  const handleFilterTypeChange = (next: WizardFilterType) => {
    setFilterType(next);
    // server mode filters by pattern, a leftover * would expose everything
    setUseWildcard(next === "pattern");
    setEntityPattern(next === "pattern" ? entityPattern || "*" : "");
    if (next === "label" && !labelsLoaded && !labelsLoading) {
      loadLabels();
    }
  };

  const fetchNextPort = useCallback(async () => {
    try {
      const res = await fetch("api/matter/next-port");
      if (res.ok) {
        const data = (await res.json()) as { port: number };
        setCurrentBridge((prev) => ({ ...prev, port: data.port }));
      }
    } catch {
      // Use default port
    }
  }, []);

  useEffect(() => {
    if (open) {
      fetchNextPort();
      setActiveStep(0);
      setBridges([]);
      setFinished(false);
      setSelectedTemplate(undefined);
      setCurrentBridge((prev) => ({
        name: "",
        port: Number.isNaN(prev.port) ? 5540 : prev.port,
        serverMode: false,
      }));
      setUseWildcard(true);
      setEntityPattern("*");
      setExcludePattern("");
      setError(null);
      setSelectedController(undefined);
      setUserFlags({});
      setFilterType("pattern");
      setPicked(nothingPicked);
      setLabels([]);
      setLabelsLoaded(false);
      setLabelsLoading(false);
    }
  }, [open, fetchNextPort]);

  const applyTemplate = useCallback((template: BridgeTemplate | null) => {
    setSelectedTemplate(template ?? undefined);
    setUserFlags({});
    if (template) {
      setCurrentBridge((prev) => ({
        ...prev,
        name: template.name,
        serverMode: template.featureFlags?.serverMode ?? false,
        icon: template.icon,
      }));
      // Pre-fill entity pattern from template filter
      const includes = template.filter.include;
      if (includes.length > 0) {
        setUseWildcard(false);
        if (isServerModeBridge(template.featureFlags)) {
          const patterns = includes.map((m) =>
            m.type === HomeAssistantMatcherType.Domain
              ? `${m.value}.*`
              : m.value,
          );
          setEntityPattern(patterns.join(", "));
        } else {
          setEntityPattern(includes.map((m) => m.value).join(", "));
        }
      }
      const excludes = template.filter.exclude;
      setExcludePattern(excludes.map((m) => m.value).join(", "));
    } else {
      setCurrentBridge((prev) => ({
        ...prev,
        name: "",
        serverMode: false,
        icon: undefined,
      }));
      setUseWildcard(true);
      setEntityPattern("*");
      setExcludePattern("");
      setFilterType("pattern");
      setPicked(nothingPicked);
    }
  }, []);

  const applyController = useCallback((profile: ControllerProfile | null) => {
    setSelectedController(profile ?? undefined);
  }, []);

  const handleNext = () => {
    if (activeStep === 0) {
      // Template step, just proceed
      setError(null);
    }
    if (activeStep === 1) {
      // Controller step, just proceed
      setError(null);
    }
    if (activeStep === 2) {
      if (!currentBridge.name.trim()) {
        setError(t("bridgeWizard.nameRequired"));
        return;
      }
      setError(null);
      if (!portValid) return;
    }
    if (activeStep === 3) {
      // an empty include list means include everything on the backend,
      // never let that happen by accident
      if (filter.include.length === 0) {
        setError(
          filterType === "label" && !serverModeActive
            ? t("bridgeWizard.labelRequired")
            : t("bridgeWizard.filterRequired"),
        );
        return;
      }
      setError(null);
    }
    setActiveStep((prev) => prev + 1);
  };

  const handleBack = () => {
    setActiveStep((prev) => prev - 1);
    setError(null);
  };

  const handleAddAnother = async () => {
    // stay on the review step so the error stays visible
    const created = await createBridgeAsync();
    if (!created) {
      return;
    }
    setBridges((prev) => [...prev, created]);
    setSelectedTemplate(undefined);
    setSelectedController(undefined);
    setUserFlags({});
    setCurrentBridge((prev) => ({
      name: "",
      port: prev.port,
      serverMode: false,
    }));
    fetchNextPort();
    setActiveStep(0);
    setUseWildcard(true);
    setEntityPattern("*");
    setExcludePattern("");
    setFilterType("pattern");
    setPicked(nothingPicked);
  };

  const createBridgeAsync = async () => {
    setLoading(true);
    setError(null);
    try {
      const flags: BridgeFeatureFlags = {
        ...featureFlags,
        ...(currentBridge.serverMode ? { serverMode: true } : {}),
      };
      const hasFlags = Object.keys(flags).length > 0;
      const request: CreateBridgeRequest = {
        name: currentBridge.name,
        port: currentBridge.port,
        filter,
        featureFlags: hasFlags ? flags : undefined,
        icon: currentBridge.icon,
      };
      return await apiCreateBridge(request);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("bridgeWizard.createFailed"));
      return undefined;
    } finally {
      setLoading(false);
    }
  };

  const handleComplete = async () => {
    const created = await createBridgeAsync();
    if (!created) return;
    onComplete();
    if (bridges.length === 0) {
      onClose();
      navigate(navigation.bridge(created.id));
      return;
    }
    setBridges((prev) => [...prev, created]);
    setFinished(true);
  };

  const handleCancel = () => {
    if (bridges.length === 0) {
      onClose();
      return;
    }
    // the bridges from "Add another" exist already and still need pairing
    onComplete();
    setFinished(true);
  };

  const renderTemplateStep = () => (
    <Box sx={{ mt: 2 }}>
      <Typography variant="body1" gutterBottom>
        {t("bridgeWizard.templateDescription")}
      </Typography>
      <Box sx={{ mt: 2 }}>
        <BridgeTemplateSelector
          selectedTemplate={selectedTemplate?.id}
          onSelect={applyTemplate}
        />
      </Box>
    </Box>
  );

  const renderControllerStep = () => (
    <Box sx={{ mt: 2 }}>
      <Typography variant="body1" gutterBottom>
        {t("bridgeWizard.controllerDescription")}
      </Typography>
      <Grid container spacing={1.5} sx={{ mt: 1 }}>
        {controllerProfiles.map((profile) => {
          const isSelected = selectedController?.id === profile.id;
          return (
            <Grid key={profile.id} size={{ xs: 12, sm: 6 }}>
              <Card
                variant="outlined"
                sx={{
                  borderColor: isSelected ? "primary.main" : "divider",
                  borderWidth: isSelected ? 2 : 1,
                  bgcolor: isSelected ? "action.selected" : "background.paper",
                  transition: "all 0.15s ease",
                }}
              >
                <CardActionArea
                  onClick={() => applyController(isSelected ? null : profile)}
                  aria-pressed={isSelected}
                  sx={{
                    p: 0,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    justifyContent: "flex-start",
                  }}
                >
                  <CardContent
                    sx={{ p: 1.5, "&:last-child": { pb: 1.5 }, width: "100%" }}
                  >
                    <Box display="flex" alignItems="center" gap={1} mb={0.5}>
                      <ControllerIcon id={profile.id} />
                      <Typography variant="subtitle2" sx={{ flexGrow: 1 }}>
                        {profile.name}
                      </Typography>
                      {isSelected && (
                        <CheckCircleIcon
                          color="primary"
                          sx={{ fontSize: 18 }}
                        />
                      )}
                    </Box>
                    <Typography variant="caption" color="text.secondary">
                      {profile.description}
                    </Typography>
                    {isSelected && (
                      <Box display="flex" gap={0.5} flexWrap="wrap" mt={0.5}>
                        {Object.entries(profile.featureFlags)
                          .filter(([, v]) => v)
                          .map(([k]) => (
                            <Chip
                              key={k}
                              label={flagLabel(k)}
                              size="small"
                              variant="outlined"
                            />
                          ))}
                      </Box>
                    )}
                  </CardContent>
                </CardActionArea>
              </Card>
            </Grid>
          );
        })}
      </Grid>
      <Typography
        variant="caption"
        color="text.secondary"
        sx={{ mt: 2, display: "block" }}
      >
        {t("bridgeWizard.controllerHint")}
      </Typography>
    </Box>
  );

  const renderStep0 = () => (
    <Box sx={{ mt: 2 }}>
      <Typography variant="body1" gutterBottom>
        {selectedTemplate
          ? t("bridgeWizard.templateApplied", { name: selectedTemplate.name })
          : t("bridgeWizard.bridgeInfoDescription")}
      </Typography>
      <TextField
        fullWidth
        label={t("bridgeWizard.bridgeName")}
        value={currentBridge.name}
        onChange={(e) =>
          setCurrentBridge((prev) => ({ ...prev, name: e.target.value }))
        }
        margin="normal"
        placeholder={t("bridgeWizard.namePlaceholder")}
        slotProps={{ htmlInput: { maxLength: 32 } }}
        error={!!error}
        helperText={error}
      />
      <TextField
        fullWidth
        label={t("bridgeWizard.portLabel")}
        type="number"
        value={Number.isNaN(currentBridge.port) ? "" : currentBridge.port}
        onChange={(e) =>
          setCurrentBridge((prev) => ({
            ...prev,
            port: parseInt(e.target.value, 10),
          }))
        }
        margin="normal"
        error={!portValid}
        helperText={
          portValid
            ? t("bridgeWizard.portAutoAssign")
            : t("bridgeWizard.portInvalid")
        }
      />
      <Tooltip title={t("bridgeWizard.serverModeTooltip")} placement="right">
        <FormControlLabel
          control={
            <Checkbox
              checked={serverModeActive}
              disabled={featureFlags.appleAdaptiveTemperature === true}
              onChange={(e) =>
                setCurrentBridge((prev) => ({
                  ...prev,
                  serverMode: e.target.checked,
                }))
              }
            />
          }
          label={t("bridgeWizard.serverModeLabel")}
          sx={{ mt: 1 }}
        />
      </Tooltip>
      {serverModeActive && (
        <Alert severity="info" sx={{ mt: 1 }}>
          <Trans i18nKey="bridgeWizard.serverModeEnabledInfo" />
        </Alert>
      )}
      {bridges.length > 0 && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2" color="text.secondary">
            {t("bridgeWizard.bridgesCreated", { count: bridges.length })}:
          </Typography>
          <Box display="flex" gap={1} flexWrap="wrap" mt={1}>
            {bridges.map((b) => (
              <Chip key={b.id} label={`${b.name} (:${b.port})`} size="small" />
            ))}
          </Box>
        </Box>
      )}
    </Box>
  );

  const renderStep1 = () => (
    <Box sx={{ mt: 2 }}>
      <Typography variant="body1" gutterBottom>
        {selectedTemplate
          ? t("bridgeWizard.filterPreConfiguredFrom", {
              name: selectedTemplate.name,
            })
          : t("bridgeWizard.entityFilterDescription")}
      </Typography>
      {serverModeActive && (
        <Alert severity="warning" sx={{ mt: 1, mb: 1 }}>
          <Trans
            i18nKey="bridgeWizard.serverModeFilterWarning"
            values={{ max: MAX_SERVER_MODE_DEVICES }}
            components={{ code: <code /> }}
          />
        </Alert>
      )}
      {!selectedTemplate && !serverModeActive && (
        <ToggleButtonGroup
          exclusive
          size="small"
          color="primary"
          value={filterType}
          onChange={(_, next) => next && handleFilterTypeChange(next)}
          sx={{ mt: 1, mb: 0.5, flexWrap: "wrap" }}
        >
          <ToggleButton value="pattern">
            {t("bridgeWizard.filterTypePattern")}
          </ToggleButton>
          <ToggleButton value="domain">
            {t("bridgeWizard.filterTypeDomain")}
          </ToggleButton>
          <ToggleButton value="area">
            {t("bridgeWizard.filterTypeArea")}
          </ToggleButton>
          <ToggleButton value="label">
            {t("bridgeWizard.filterTypeLabel")}
          </ToggleButton>
        </ToggleButtonGroup>
      )}
      {!selectedTemplate && (serverModeActive || filterType === "pattern") && (
        <FormControlLabel
          control={
            <Switch
              checked={useWildcard}
              onChange={(e) => setUseWildcard(e.target.checked)}
            />
          }
          label={t("bridgeWizard.includeAll")}
        />
      )}
      {!selectedTemplate && !serverModeActive && filterType === "label" ? (
        <LabelFilterField
          labels={labels}
          loading={labelsLoading}
          value={picked.label}
          onChange={(label) => setPicked((prev) => ({ ...prev, label }))}
          onSwitchType={handleFilterTypeChange}
        />
      ) : !selectedTemplate &&
        !serverModeActive &&
        (filterType === "area" || filterType === "domain") ? (
        <FilterValuePicker
          key={filterType}
          type={filterType}
          value={picked[filterType]}
          onChange={(ids) =>
            setPicked((prev) => ({ ...prev, [filterType]: ids }))
          }
        />
      ) : (
        <TextField
          fullWidth
          label={
            serverModeActive
              ? t("bridgeWizard.entityId")
              : useWildcard && !selectedTemplate
                ? t("bridgeWizard.includePattern")
                : t("bridgeWizard.entityFilters")
          }
          value={
            selectedTemplate && !serverModeActive
              ? selectedTemplate.filter.include
                  .map((m) => `${m.type}:${m.value}`)
                  .join(", ")
              : entityPattern
          }
          onChange={(e) => setEntityPattern(e.target.value)}
          margin="normal"
          placeholder={
            useWildcard
              ? "* or light.*, switch.*"
              : "light.living_room, switch.kitchen"
          }
          helperText={
            serverModeActive
              ? t("bridgeWizard.serverModeEntityHint")
              : selectedTemplate
                ? t("bridgeWizard.templatePreConfigured")
                : useWildcard
                  ? t("bridgeWizard.wildcardHint")
                  : t("bridgeWizard.commaHint")
          }
          disabled={!!selectedTemplate && !serverModeActive}
        />
      )}
      {!selectedTemplate && (
        <TextField
          fullWidth
          label={t("bridgeWizard.excludePatterns")}
          value={excludePattern}
          onChange={(e) => setExcludePattern(e.target.value)}
          margin="normal"
          placeholder="sensor.*, binary_sensor.*"
          helperText={t("bridgeWizard.excludeHelperText")}
        />
      )}
      {error && filter.include.length === 0 && (
        <Alert severity="error" sx={{ mt: 1 }}>
          {error}
        </Alert>
      )}
    </Box>
  );

  const renderFeatureFlagsStep = () => (
    <Box sx={{ mt: 2 }}>
      <Typography variant="body1" gutterBottom>
        {t("bridgeWizard.featureFlagsDescription")}
        {selectedController
          ? ` ${t("bridgeWizard.recommendedFlags", { name: selectedController.name })}`
          : ` ${t("bridgeWizard.selectFlags")}`}
      </Typography>
      {wizardFlags.map((flag) => (
        <Box key={flag.key} sx={{ mt: 1 }}>
          <FormControlLabel
            control={
              <Switch
                checked={featureFlags[flag.key] === true}
                onChange={(e) =>
                  setUserFlags((prev) => ({
                    ...prev,
                    [flag.key]: e.target.checked,
                  }))
                }
              />
            }
            label={t(flag.labelKey)}
          />
          <Typography
            variant="caption"
            color="text.secondary"
            display="block"
            sx={{ ml: 7, mt: -0.5 }}
          >
            {t(flag.descriptionKey)}
          </Typography>
        </Box>
      ))}
    </Box>
  );

  const renderStep2 = () => {
    const flagEntries = Object.entries(featureFlags).filter(
      ([, v]) => v === true,
    );
    return (
      <Box sx={{ mt: 2 }}>
        <Typography variant="body1" gutterBottom>
          {t("bridgeWizard.reviewDescription")}
        </Typography>
        <Card variant="outlined" sx={{ mt: 2 }}>
          <CardContent>
            <Box display="flex" alignItems="center" gap={1} mb={1}>
              <DevicesIcon />
              <Typography variant="h6">{currentBridge.name}</Typography>
            </Box>
            <Typography variant="body2" color="text.secondary">
              {t("bridgeWizard.portLabel")}: {currentBridge.port}
            </Typography>
            {selectedTemplate && (
              <Chip
                label={t("bridgeWizard.reviewTemplate", {
                  name: selectedTemplate.name,
                })}
                size="small"
                color="info"
                variant="outlined"
                sx={{ mt: 1, mr: 0.5 }}
              />
            )}
            {serverModeActive && (
              <Chip
                icon={<SmartToyIcon />}
                label={t("bridge.serverMode")}
                color="primary"
                size="small"
                sx={{ mt: 1 }}
              />
            )}
            {flagEntries.length > 0 && (
              <Box display="flex" gap={0.5} flexWrap="wrap" mt={1}>
                {flagEntries
                  .filter(([key]) => key !== "serverMode")
                  .map(([key]) => (
                    <Chip
                      key={key}
                      label={flagLabel(key)}
                      size="small"
                      variant="outlined"
                    />
                  ))}
              </Box>
            )}
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
              {t("bridgeWizard.reviewInclude", {
                value: filter.include
                  .map((m) => `${m.type}:${m.value}`)
                  .join(", "),
              })}
            </Typography>
            {error && (
              <Typography variant="body2" color="error" sx={{ mt: 1 }}>
                {error}
              </Typography>
            )}
            {filter.exclude.length > 0 && (
              <Typography variant="body2" color="text.secondary">
                {t("bridgeWizard.reviewExclude", {
                  value: filter.exclude.map((m) => m.value).join(", "),
                })}
              </Typography>
            )}
          </CardContent>
        </Card>
        <PreflightPanel
          port={currentBridge.port}
          controller={selectedController?.id}
        />
        {bridges.length > 0 && (
          <Box sx={{ mt: 2 }}>
            <Typography variant="subtitle2">
              {t("bridgeWizard.bridgesCreated", { count: bridges.length })}
            </Typography>
          </Box>
        )}
      </Box>
    );
  };

  if (finished) {
    return (
      <Dialog
        open={open}
        onClose={(_, reason) => {
          if (reason !== "backdropClick") onClose();
        }}
        maxWidth="md"
        fullWidth
        fullScreen={fullScreen}
      >
        <DialogTitle>
          {t("bridgeWizard.bridgesCreated", { count: bridges.length })}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body1">{t("bridgeWizard.pairEach")}</Typography>
          <List component="div">
            {bridges.map((b) => (
              <ListItemButton
                key={b.id}
                component={Link}
                to={navigation.bridge(b.id)}
                onClick={onClose}
              >
                <ListItemIcon>
                  <QrCode2Icon />
                </ListItemIcon>
                <ListItemText
                  primary={b.name}
                  secondary={t("bridgeWizard.openPairing")}
                />
              </ListItemButton>
            ))}
          </List>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose}>{t("common.close")}</Button>
        </DialogActions>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={(_, reason) => {
        // a stray click outside must not throw away the entered setup
        if (reason !== "backdropClick" && !loading) handleCancel();
      }}
      maxWidth="md"
      fullWidth
      fullScreen={fullScreen}
    >
      <DialogTitle>
        <Box display="flex" alignItems="center" gap={1}>
          <SettingsIcon />
          <span>{t("bridgeWizard.title")}</span>
        </Box>
      </DialogTitle>
      <DialogContent>
        <Stepper
          activeStep={activeStep}
          alternativeLabel
          sx={{
            mt: 1,
            "& .MuiStepLabel-label:not(.Mui-active)": {
              display: { xs: "none", sm: "block" },
            },
          }}
        >
          {stepKeys.map((key) => (
            <Step key={key}>
              <StepLabel>{t(key)}</StepLabel>
            </Step>
          ))}
        </Stepper>
        {activeStep === 0 && renderTemplateStep()}
        {activeStep === 1 && renderControllerStep()}
        {activeStep === 2 && renderStep0()}
        {activeStep === 3 && renderStep1()}
        {activeStep === 4 && renderFeatureFlagsStep()}
        {activeStep === 5 && renderStep2()}
        {/* stays mounted from the filter to the review step, so the review
            does not ask for the same list again */}
        {activeStep >= 3 && filter.include.length > 0 && (
          <Box sx={{ display: activeStep === 4 ? "none" : "block" }}>
            <FilterPreview
              filter={filter}
              includeHiddenEntities={featureFlags.includeHiddenEntities}
              serverMode={serverModeActive}
            />
          </Box>
        )}
      </DialogContent>
      <DialogActions
        disableSpacing
        sx={{ px: 3, pb: 2, flexWrap: "wrap", gap: 1 }}
      >
        <Button onClick={handleCancel} disabled={loading}>
          {t("common.cancel")}
        </Button>
        <Box sx={{ flex: 1 }} />
        {activeStep > 0 && (
          <Button
            onClick={handleBack}
            startIcon={<ArrowBackIcon />}
            disabled={loading}
          >
            {t("common.back")}
          </Button>
        )}
        {activeStep < stepKeys.length - 1 && (
          <Button
            variant="contained"
            onClick={handleNext}
            endIcon={<ArrowForwardIcon />}
            disabled={loading}
          >
            {activeStep === 0 && !selectedTemplate
              ? t("bridgeWizard.skipTemplate")
              : activeStep === 1 && !selectedController
                ? t("common.skip")
                : t("common.next")}
          </Button>
        )}
        {activeStep === stepKeys.length - 1 && (
          <>
            <Button
              variant="outlined"
              onClick={handleAddAnother}
              startIcon={<AddIcon />}
              disabled={loading}
            >
              {t("bridgeWizard.addAnother")}
            </Button>
            <Button
              variant="contained"
              onClick={handleComplete}
              startIcon={
                loading ? <CircularProgress size={16} /> : <CheckIcon />
              }
              disabled={loading}
            >
              {loading
                ? t("bridgeWizard.creating")
                : t("bridgeWizard.createBridge")}
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}

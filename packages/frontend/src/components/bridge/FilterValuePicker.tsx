import { HomeAssistantDomain } from "@home-assistant-matter-hub/common";
import Alert from "@mui/material/Alert";
import Autocomplete, { createFilterOptions } from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import TextField from "@mui/material/TextField";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchAreas, fetchFilterValues } from "../../api/labels.ts";

interface Option {
  id: string;
  name: string;
}

interface FilterValuePickerProps {
  type: "area" | "domain";
  value: string[];
  onChange: (ids: string[]) => void;
}

const texts = {
  area: {
    label: "labels.areasSection",
    hint: "bridgeWizard.pickAreasHint",
    empty: "labels.noAreas",
  },
  domain: {
    label: "labels.domains",
    hint: "bridgeWizard.pickDomainsHint",
    empty: "bridgeWizard.noDomains",
  },
};

const filterOptions = createFilterOptions<Option>({
  stringify: (option) => `${option.name} ${option.id}`,
});

// Area and domain picker for the wizard. It shows names and hands out ids.
export function FilterValuePicker({
  type,
  value,
  onChange,
}: FilterValuePickerProps) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<Option[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      if (type === "area") {
        const areas = await fetchAreas();
        setOptions(areas.map((a) => ({ id: a.area_id, name: a.name })));
      } else {
        const { domains } = await fetchFilterValues();
        setOptions(
          domains
            .filter((id) => id in HomeAssistantDomain)
            .map((id) => ({ id, name: t(`bridgeWizard.domainNames.${id}`) }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      }
    } catch {
      setFailed(true);
    }
  }, [type, t]);

  useEffect(() => {
    load();
  }, [load]);

  const refresh = (
    <Button color="inherit" size="small" onClick={load}>
      {t("common.refresh")}
    </Button>
  );

  if (failed) {
    return (
      <Alert severity="error" sx={{ mt: 1 }} action={refresh}>
        {t("bridgeWizard.pickerFailed")}
      </Alert>
    );
  }

  if (!options) {
    return (
      <Box sx={{ display: "flex", justifyContent: "center", p: 2 }}>
        <CircularProgress size={20} />
      </Box>
    );
  }

  if (options.length === 0) {
    return (
      <Alert severity="info" sx={{ mt: 1 }} action={refresh}>
        {t(texts[type].empty)} {t("bridgeWizard.pickerOtherType")}
      </Alert>
    );
  }

  return (
    <Autocomplete
      multiple
      disableCloseOnSelect
      options={options}
      value={value.map(
        (id) => options.find((o) => o.id === id) ?? { id, name: id },
      )}
      onChange={(_, next) => onChange(next.map((o) => o.id))}
      getOptionLabel={(option) => option.name}
      getOptionKey={(option) => option.id}
      isOptionEqualToValue={(option, selected) => option.id === selected.id}
      filterOptions={filterOptions}
      noOptionsText={t("labels.noValues")}
      renderInput={(params) => (
        <TextField
          {...params}
          label={t(texts[type].label)}
          helperText={t(texts[type].hint)}
          margin="normal"
        />
      )}
    />
  );
}

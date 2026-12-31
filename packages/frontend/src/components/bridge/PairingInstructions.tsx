import Box from "@mui/material/Box";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useTranslation } from "react-i18next";
import { ControllerIcon } from "./ControllerIcon.tsx";

const hubs = [
  {
    icon: "apple_home" as const,
    title: "bridge.pairAppleHome",
    steps: [
      "bridge.pairAppleHome1",
      "bridge.pairAppleHome2",
      "bridge.pairAppleHome3",
      "bridge.pairAppleHome4",
      "bridge.pairAppleHome5",
    ],
  },
  {
    icon: "google_home" as const,
    title: "bridge.pairGoogleHome",
    steps: [
      "bridge.pairGoogleHome1",
      "bridge.pairGoogleHome2",
      "bridge.pairGoogleHome3",
      "bridge.pairGoogleHome4",
    ],
  },
  {
    icon: "alexa" as const,
    title: "bridge.pairAlexa",
    steps: [
      "bridge.pairAlexa1",
      "bridge.pairAlexa2",
      "bridge.pairAlexa3",
      "bridge.pairAlexa4",
      "bridge.pairAlexa5",
      "bridge.pairAlexa6",
      "bridge.pairAlexa7",
    ],
  },
] as const;

export function PairingInstructions({
  alreadyPaired,
}: {
  alreadyPaired: boolean;
}) {
  const { t } = useTranslation();

  return (
    <Stack spacing={2} sx={{ mt: 3 }}>
      {alreadyPaired && (
        <Typography variant="body2" color="text.secondary">
          {t("bridge.pairAddControllerFirst", {
            button: t("bridge.addController"),
          })}
        </Typography>
      )}
      {hubs.map((hub) => (
        <Box key={hub.icon}>
          <Box display="flex" alignItems="center" gap={1} mb={0.5}>
            <ControllerIcon id={hub.icon} />
            <Typography variant="subtitle2">{t(hub.title)}</Typography>
          </Box>
          <Typography
            component="ol"
            variant="body2"
            color="text.secondary"
            sx={{ m: 0, pl: 2.5 }}
          >
            {hub.steps.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </Typography>
        </Box>
      ))}
    </Stack>
  );
}

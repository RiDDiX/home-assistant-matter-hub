import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Link from "@mui/material/Link";
import type { SxProps, Theme } from "@mui/material/styles";
import { useTranslation } from "react-i18next";
import { connectivityDocsUrl } from "./preflight.ts";

// The last pairing stopped at the attestation step. A certified-only
// controller and a cancelled pairing look the same there, so it names both.
export function PairingRefusedAlert({
  at,
  sx,
}: {
  at: string | undefined;
  sx?: SxProps<Theme>;
}) {
  const { t } = useTranslation();
  if (!at) return null;
  return (
    <Alert severity="warning" sx={sx}>
      <AlertTitle>
        {t("pairingNotice.title", { time: new Date(at).toLocaleString() })}
      </AlertTitle>
      {t("pairingNotice.text")}{" "}
      <Link
        href={`${connectivityDocsUrl}#controllers-that-only-pair-with-csa-certified-products`}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t("pairingNotice.docs")}
      </Link>
    </Alert>
  );
}

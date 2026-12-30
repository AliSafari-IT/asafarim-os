"use client";
/** The hidden field that tells the server the learner's time zone, so a completion counts for their own day. */
import { useEffect, useState } from "react";

export function TimeZoneField() {
  const [tz, setTz] = useState("");
  useEffect(() => setTz(Intl.DateTimeFormat().resolvedOptions().timeZone), []);
  return <input type="hidden" name="tz" value={tz} readOnly />;
}

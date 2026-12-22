await import(process.argv.includes("--freshness")
  ? "../test-session-freshness.mjs"
  : "../test-sessions-accessibility.mjs");

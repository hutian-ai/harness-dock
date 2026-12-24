export default {
  "*": [
    "oxlint --fix --no-error-on-unmatched-pattern",
    "prettier --write --ignore-unknown",
  ],
};

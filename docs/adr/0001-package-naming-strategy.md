# Preserve existing package names and scope new packages

> **Superseded in part by [ADR 0003](0003-retire-unmaintained-extensions.md).** The decision to retain `pi-adaptive-thinking` and `pi-byterover` is retired. The decision to scope new extension and library packages under `@ian-pascoe` still holds.

The published packages retain their existing unscoped names, `pi-adaptive-thinking` and `pi-byterover`, to avoid breaking current installs. New extension and library packages use the `@ian-pascoe` scope, including `@ian-pascoe/pi-utils`: `pi-minimal-subagents` was already owned by another publisher, while the npm organization provides a clean namespace whose ownership is independent of a personal account handle. This deliberately favors compatibility for existing users and consistent organization ownership for new packages over uniform naming across the collection.

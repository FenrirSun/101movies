import { mountBrowse, type ViewCleanup } from "./Home";

export function mount(container: HTMLElement): ViewCleanup {
  return mountBrowse(container, "rankings");
}

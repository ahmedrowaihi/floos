/** Mounts a gateway's secure card fields into host-owned elements and turns them into a server input. */
export interface CardDriver {
  gateway: string;
  mount(data: Record<string, string>): Promise<void>;
  collect(): Promise<Record<string, unknown>>;
  destroy?(): void;
}

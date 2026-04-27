"use client";

// Stub: In standalone agent frontend, all permissions are granted
export function usePermissions() {
  return {
    hasPermission: (_perm: string) => true,
    isLoading: false,
    permissions: [],
  };
}

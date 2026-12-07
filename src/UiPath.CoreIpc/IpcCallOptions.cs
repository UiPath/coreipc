using System;
using System.Threading;

namespace UiPath.Ipc;

/// <summary>Ambient options for the IPC calls made on the current async flow, letting a POCO
/// contract carry a per-call deadline without a <see cref="Message"/> parameter. The caller-side
/// counterpart of <see cref="IpcContext"/>; an explicit <see cref="Message"/> argument still wins.</summary>
public sealed record IpcCallOptions
{
    private static readonly AsyncLocal<IpcCallOptions?> CurrentOptions = new();
    private static readonly IpcCallOptions None = new();

    /// <summary>The options in force on the current async flow. Never null: outside any scope it is
    /// empty, so <c>Current with { ... }</c> changes only what it names.</summary>
    public static IpcCallOptions Current => CurrentOptions.Value ?? None;

    /// <summary>How long a call may take before the caller gives up. <see cref="TimeSpan.Zero"/>, the
    /// default, sets no deadline: calls use the client's own timeout, even inside an outer scope.
    /// Build on <c>Current with { ... }</c> to keep the outer deadline.</summary>
    public TimeSpan RequestTimeout { get; init; }

    /// <summary>Makes <paramref name="options"/> the <see cref="Current"/> options until the returned
    /// scope is disposed, then restores the previous ones, so nested scopes compose.</summary>
    public static IDisposable Push(IpcCallOptions options)
    {
        if (options is null) throw new ArgumentNullException(nameof(options));

        var previous = CurrentOptions.Value;
        CurrentOptions.Value = options;
        return new Scope(previous);
    }

    private sealed class Scope : IDisposable
    {
        private readonly IpcCallOptions? _previous;
        private bool _disposed;

        public Scope(IpcCallOptions? previous) => _previous = previous;

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }
            _disposed = true;
            CurrentOptions.Value = _previous;
        }
    }
}

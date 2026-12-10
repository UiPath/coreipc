using Microsoft.Extensions.DependencyInjection;
using UiPath.Ipc.Transport.NamedPipe;

namespace UiPath.Ipc.Tests;

// A POCO contract: no `Message` parameter, yet the caller can still bound the call.
public interface ISlowProbe
{
    Task<string> Slow();
    Task<TimeSpan> AskTheCallback(bool upload);
}

public interface ISlowProbeCallback
{
    Task<TimeSpan> AmbientRequestTimeout();
    // An upload handler runs on the receive loop, not on the thread pool like any other callback.
    Task<TimeSpan> AmbientRequestTimeoutDuringUpload(Stream stream);
}

public sealed class SlowProbe : ISlowProbe
{
    public async Task<string> Slow()
    {
        await Task.Delay(TimeSpan.FromSeconds(30));
        return "done";
    }

    public Task<TimeSpan> AskTheCallback(bool upload)
    {
        var callback = IpcContext.Current!.GetCallback<ISlowProbeCallback>();
        return upload ? callback.AmbientRequestTimeoutDuringUpload(new MemoryStream()) : callback.AmbientRequestTimeout();
    }
}

public sealed class SlowProbeCallback : ISlowProbeCallback
{
    public Task<TimeSpan> AmbientRequestTimeout() => Task.FromResult(IpcCallOptions.Current.RequestTimeout);

    public Task<TimeSpan> AmbientRequestTimeoutDuringUpload(Stream stream) => AmbientRequestTimeout();
}

public sealed class IpcCallOptionsTests
{
    [Fact]
    public void Current_IsEmpty_OutsideAnyScope()
        => IpcCallOptions.Current.ShouldBe(new IpcCallOptions());

    [Fact]
    public void Push_SetsAndRestores_AndNests()
    {
        IpcCallOptions.Current.ShouldBe(new IpcCallOptions());
        using (IpcCallOptions.Push(new() { RequestTimeout = TimeSpan.FromSeconds(7) }))
        {
            IpcCallOptions.Current.RequestTimeout.ShouldBe(TimeSpan.FromSeconds(7));
            using (IpcCallOptions.Push(IpcCallOptions.Current with { RequestTimeout = TimeSpan.FromSeconds(3) }))
            {
                IpcCallOptions.Current.RequestTimeout.ShouldBe(TimeSpan.FromSeconds(3));
            }
            IpcCallOptions.Current.RequestTimeout.ShouldBe(TimeSpan.FromSeconds(7));
        }
        IpcCallOptions.Current.ShouldBe(new IpcCallOptions());
    }

    [Fact]
    public void Push_RestoresOnThrow()
    {
        try
        {
            using (IpcCallOptions.Push(new() { RequestTimeout = TimeSpan.FromSeconds(5) }))
            {
                throw new InvalidOperationException("boom");
            }
        }
        catch (InvalidOperationException)
        {
        }

        IpcCallOptions.Current.ShouldBe(new IpcCallOptions());
    }

    [Fact]
    public async Task AmbientTimeout_BoundsACallOnAPocoContract()
    {
        await using var pair = await Pair.Create();

        // The contract takes no Message, so before this the caller had no way to bound the call.
        using (IpcCallOptions.Push(new() { RequestTimeout = TimeSpan.FromMilliseconds(200) }))
        {
            await Should.ThrowAsync<TimeoutException>(() => pair.Proxy.Slow());
        }
    }

    [Fact]
    public async Task WithoutTheScope_TheSameCallIsNotBounded()
    {
        await using var pair = await Pair.Create();

        var call = pair.Proxy.Slow();
        var finished = await Task.WhenAny(call, Task.Delay(TimeSpan.FromSeconds(1)));
        finished.ShouldNotBe(call, "the call must still be in flight, i.e. unbounded");
    }

    [Fact]
    public async Task AmbientTimeout_StillBoundsTheCall_WhenFlowIsSuppressedOnANonDefaultContext()
    {
        await using var pair = await Pair.Create();

        // A non-default context sends the call through Task.Run, which carries nothing while flow is suppressed.
        Task<string> call;
        var previous = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(new NonDefaultContext());
        try
        {
            using (IpcCallOptions.Push(new() { RequestTimeout = TimeSpan.FromMilliseconds(200) }))
            {
                var flow = ExecutionContext.SuppressFlow();
                try
                {
                    call = pair.Proxy.Slow();
                }
                finally
                {
                    flow.Undo();
                }
            }
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(previous);
        }

        await Should.ThrowAsync<TimeoutException>(() => call);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ACallback_DoesNotSeeTheOptionsOfTheScopeThatOpenedTheConnection(bool upload)
    {
        await using var pair = await Pair.Create();

        using (IpcCallOptions.Push(new() { RequestTimeout = TimeSpan.FromSeconds(7) }))
        {
            (await pair.Proxy.AskTheCallback(upload)).ShouldBe(TimeSpan.Zero);
        }

        (await pair.Proxy.AskTheCallback(upload)).ShouldBe(TimeSpan.Zero);
    }

    private sealed class NonDefaultContext : SynchronizationContext
    {
    }

    private sealed class Pair : IAsyncDisposable
    {
        private readonly IpcServer _server;
        public ISlowProbe Proxy { get; }

        private Pair(IpcServer server, ISlowProbe proxy)
        {
            _server = server;
            Proxy = proxy;
        }

        public static async Task<Pair> Create()
        {
            var pipeName = $"ipctest_opts_{Guid.NewGuid():N}";

            var server = new IpcServer
            {
                Transport = new NamedPipeServerTransport { PipeName = pipeName },
                Endpoints = new() { typeof(ISlowProbe) },
                ServiceProvider = new ServiceCollection()
                    .AddLogging()
                    .AddSingleton<ISlowProbe, SlowProbe>()
                    .BuildServiceProvider(),
            };

            var client = new IpcClient
            {
                Transport = new NamedPipeClientTransport { PipeName = pipeName },
                Callbacks = new() { { typeof(ISlowProbeCallback), new SlowProbeCallback() } },
            };
            var proxy = client.GetProxy<ISlowProbe>();

            server.Start();
            await Task.Yield();
            return new Pair(server, proxy);
        }

        public async ValueTask DisposeAsync()
        {
            (Proxy as IpcProxy)?.Dispose();
            await ((Proxy as IpcProxy)?.CloseConnection() ?? default);
            await _server.DisposeAsync();
        }
    }
}

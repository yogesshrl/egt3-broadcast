// egt3-lmu-reader: copies Le Mans Ultimate's official shared memory to the eGT3 server.
//
// The game publishes timing in a named block of memory for tools like this one. This program only takes copies of it, 20
// times a second, and writes them to its standard output. It doesn't touch the game itself: no plugin, no injection.
// The bytes are taken apart in server/lmu.js.
//
//   frame:  "LMU1"  int32 length  payload
//   payload: int32 scoring bytes, int32 vehicle bytes, int32 telemetry bytes, then the three blocks
//   A frame of length 0 means: the game isn't running. A frame starting with "LMUE" carries an error text.
//
// It ends when its standard input closes, so it can't outlive the server.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static unsafe class LmuReader
{
    // Where things are in the block, for the 64-bit game. server/lmu.js holds the offsets inside each record.
    const int Scoring = 1632, ScoringSize = 548, Vehicles = Scoring + 560, VehicleSize = 584;
    const int Telemetry = 128464, TelemetryCars = Telemetry + 4, TelemetrySize = 1888;
    const int Total = 324824, MaxCars = 104, NumVehicles = Scoring + 104;
    const int PeriodMs = 50;

    static volatile bool stop;
    static Stream output;
    static byte[] copy = new byte[Total];

    static int Main(string[] args)
    {
        string map = "LMU_Data";
        bool test = false;
        for (int k = 0; k + 1 < args.Length; k++) if (args[k] == "--map") { map = args[k + 1]; test = true; }

        output = Console.OpenStandardOutput();
        var watch = new Thread(delegate()
        {
            try { using (Stream input = Console.OpenStandardInput()) while (input.ReadByte() >= 0) { } } catch (IOException) { }
            stop = true;
        });
        watch.IsBackground = true;
        watch.Start();

        try
        {
            while (!stop)
            {
                // The block can stay behind after the game closed when another tool holds it open: then it's old data.
                if (test || GameRuns()) Read(map, test);
                if (stop) break;
                Send("LMU1", new byte[0], 0);
                for (int k = 0; k < 20 && !stop; k++) Thread.Sleep(100);
            }
        }
        catch (IOException) { } // the server is gone
        return 0;
    }

    static bool GameRuns()
    {
        Process[] list = Process.GetProcessesByName("Le Mans Ultimate");
        foreach (Process p in list) p.Dispose();
        return list.Length > 0;
    }

    static void Read(string map, bool test)
    {
        MemoryMappedFile file = null, lockFile = null;
        MemoryMappedViewAccessor view = null, lockView = null;
        EventWaitHandle lockEvent = null;
        byte* data = null, busy = null;
        try
        {
            try
            {
                file = MemoryMappedFile.OpenExisting(map, MemoryMappedFileRights.Read);
                view = file.CreateViewAccessor(0, Total, MemoryMappedFileAccess.Read);
            }
            catch (FileNotFoundException) { return; } // the game is still starting
            catch (UnauthorizedAccessException)
            {
                Error("Windows refused access to the game's data. If the game runs as administrator, start eGT3 as administrator too.");
                return;
            }
            view.SafeMemoryMappedViewHandle.AcquirePointer(ref data);
            if (!test)
            {
                try
                {
                    lockFile = MemoryMappedFile.OpenExisting("LMU_SharedMemoryLockData", MemoryMappedFileRights.ReadWrite);
                    lockView = lockFile.CreateViewAccessor(0, 8, MemoryMappedFileAccess.ReadWrite);
                    lockView.SafeMemoryMappedViewHandle.AcquirePointer(ref busy);
                    lockEvent = EventWaitHandle.OpenExisting("LMU_SharedMemoryLockEvent");
                }
                catch (FileNotFoundException) { }
                catch (WaitHandleCannotBeOpenedException) { }
                catch (UnauthorizedAccessException) { }
            }

            var clock = Stopwatch.StartNew();
            long next = 0, checkedAt = 0;
            while (!stop)
            {
                if (TakeCopy(data, (int*)busy, lockEvent)) SendCopy();
                if (!test && clock.ElapsedMilliseconds - checkedAt > 2000)
                {
                    checkedAt = clock.ElapsedMilliseconds;
                    if (!GameRuns()) return;
                }
                next = Math.Max(next + PeriodMs, clock.ElapsedMilliseconds);
                int wait = (int)(next - clock.ElapsedMilliseconds);
                Thread.Sleep(Math.Max(1, wait));
            }
        }
        finally
        {
            if (busy != null) lockView.SafeMemoryMappedViewHandle.ReleasePointer();
            if (data != null) view.SafeMemoryMappedViewHandle.ReleasePointer();
            if (lockEvent != null) lockEvent.Dispose();
            if (lockView != null) lockView.Dispose();
            if (lockFile != null) lockFile.Dispose();
            if (view != null) view.Dispose();
            if (file != null) file.Dispose();
        }
    }

    // state[0] counts who waits, state[1] is 1 while someone holds the lock.
    static bool TakeCopy(byte* data, int* state, EventWaitHandle freed)
    {
        if (state != null)
        {
            int tries = 0;
            while (Interlocked.CompareExchange(ref state[1], 1, 0) != 0)
            {
                if (++tries > 200) return false; // try again at the next round rather than hold anyone up
                if (tries < 100) Thread.SpinWait(50); else Thread.Sleep(0);
            }
        }
        try
        {
            int cars = Math.Max(0, Math.Min(MaxCars, *(int*)(data + NumVehicles)));
            Marshal.Copy((IntPtr)(data + Scoring), copy, Scoring, ScoringSize);
            Marshal.Copy((IntPtr)(data + Vehicles), copy, Vehicles, cars * VehicleSize);
            int tel = Math.Min(MaxCars, (int)data[Telemetry]);
            copy[Telemetry] = (byte)tel;
            Marshal.Copy((IntPtr)(data + TelemetryCars), copy, TelemetryCars, tel * TelemetrySize);
        }
        finally
        {
            if (state != null)
            {
                Interlocked.Exchange(ref state[1], 0);
                if (Thread.VolatileRead(ref state[0]) > 0 && freed != null) freed.Set();
            }
        }
        return true;
    }

    static void SendCopy()
    {
        int cars = Math.Max(0, Math.Min(MaxCars, BitConverter.ToInt32(copy, NumVehicles)));
        int veh = cars * VehicleSize, tel = copy[Telemetry] * TelemetrySize;
        var p = new byte[12 + ScoringSize + veh + tel];
        BitConverter.GetBytes(ScoringSize).CopyTo(p, 0);
        BitConverter.GetBytes(veh).CopyTo(p, 4);
        BitConverter.GetBytes(tel).CopyTo(p, 8);
        Buffer.BlockCopy(copy, Scoring, p, 12, ScoringSize);
        Buffer.BlockCopy(copy, Vehicles, p, 12 + ScoringSize, veh);
        Buffer.BlockCopy(copy, TelemetryCars, p, 12 + ScoringSize + veh, tel);
        Send("LMU1", p, p.Length);
    }

    static void Error(string text) { byte[] b = Encoding.UTF8.GetBytes(text); Send("LMUE", b, b.Length); }

    static void Send(string tag, byte[] body, int n)
    {
        output.Write(Encoding.ASCII.GetBytes(tag), 0, 4);
        output.Write(BitConverter.GetBytes(n), 0, 4);
        output.Write(body, 0, n);
        output.Flush();
    }
}

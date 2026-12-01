using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;

class UploadPlugin {
    static void Main(string[] args) {
        if (args.Length > 0) { Thread.Sleep(Timeout.Infinite); return; }
        Console.InputEncoding = new System.Text.UTF8Encoding(false);
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        var job = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Console.ReadLine());
        if ((string)job["platform"] != "douyin" || !File.Exists((string)job["file"]) || !job.ContainsKey("extra")) Environment.Exit(2);
        if ((string)job["title"] == "hold") {
            var child = Process.Start(new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "child") { UseShellExecute = false, CreateNoWindow = true });
            File.WriteAllText((string)job["file"] + ".pids", Process.GetCurrentProcess().Id + "," + child.Id);
            Console.WriteLine("{\"type\":\"progress\",\"percent\":47}");
            Thread.Sleep(Timeout.Infinite);
        }
        Console.WriteLine("{\"type\":\"published\",\"remoteId\":\"12345\",\"url\":\"https://www.douyin.com/video/12345\"}");
    }
}

using System;
using System.Collections;
using System.Linq;
using System.Reflection;

class CaptureHost
{
    static int Main(string[] args)
    {
        if (args.Length != 3)
        {
            Console.Error.WriteLine("usage: CaptureHost.exe <XamlCompiler.exe> <input.json> <output.json>");
            return 2;
        }
        Assembly asm = Assembly.LoadFrom(args[0]);
        string compilerDir = System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(args[0]));
        AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e)
        {
            string simple = e.Name.Split(',')[0];
            string candidate = System.IO.Path.Combine(compilerDir, simple + ".dll");
            if (System.IO.File.Exists(candidate))
            {
                return Assembly.LoadFrom(candidate);
            }
            return null;
        };
        Type t = null;
        Type[] types = asm.GetTypes();
        foreach (Type ty in types)
        {
            if (ty.Name == "CompileXaml" && !ty.IsInterface)
            {
                t = ty;
            }
        }
        if (t == null)
        {
            Console.Error.WriteLine("CompileXaml type not found");
            return 2;
        }
        object inst = Activator.CreateInstance(t);
        MethodInfo run = t.GetMethod("Run", BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);

        // Try the deep-dive path first: reflect into ExecuteCompilation internals to surface
        // the real exception with full stack (Run swallows it into buffered log entries).
        try
        {
            var flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;
            var mExec = t.GetMethod("ExecuteCompilation", flags);
            var tOpts = t.GetNestedType("Options", BindingFlags.NonPublic) ?? t.GetNestedType("Options");
            object opts = Activator.CreateInstance(tOpts);
            tOpts.GetProperty("JsonInputFile").SetValue(opts, args[1], null);
            tOpts.GetProperty("JsonOutputFile").SetValue(opts, args[2], null);
            try
            {
                object r = mExec.Invoke(inst, new object[] { opts });
                Console.WriteLine("ExecuteCompilation returned: " + r);
            }
            catch (Exception ex)
            {
                Console.WriteLine("ExecuteCompilation THREW: " + ex.ToString());
            }
        }
        catch (Exception deepEx)
        {
            Console.WriteLine("deep-dive failed (" + deepEx.Message + "), falling back to Run()");
        }

        int exit;
        try
        {
            string[] rest = new string[args.Length - 1];
            Array.Copy(args, 1, rest, 0, rest.Length);
            exit = (int)run.Invoke(inst, new object[] { rest });
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("INVOKE FAILED: " + ex.ToString());
            return 2;
        }
        try
        {
            PropertyInfo logProp = null;
            PropertyInfo[] props = t.GetProperties(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
            foreach (PropertyInfo p in props)
            {
                if (p.Name == "Log") { logProp = p; }
            }
            object log = logProp != null ? logProp.GetValue(inst, null) : null;
            if (log != null)
            {
                PropertyInfo entriesProp = log.GetType().GetProperty("Entries");
                IEnumerable entries = entriesProp != null ? entriesProp.GetValue(log, null) as IEnumerable : null;
                if (entries != null)
                {
                    foreach (object e in entries)
                    {
                        Type et = e.GetType();
                        PropertyInfo pm = et.GetProperty("Message");
                        PropertyInfo pt = et.GetProperty("EntryType");
                        PropertyInfo pf = et.GetProperty("File");
                        string msg = pm != null ? (string)pm.GetValue(e, null) : "";
                        object entryType = pt != null ? pt.GetValue(e, null) : null;
                        string file = pf != null ? (string)pf.GetValue(e, null) : "";
                        Console.WriteLine("[{0}] {1}  ({2})", entryType, msg, file == null ? "" : file);
                    }
                }
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("log dump failed: " + ex.Message);
        }
        return exit;
    }
}

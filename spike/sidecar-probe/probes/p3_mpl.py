import time; t=time.perf_counter()
import matplotlib
t1=time.perf_counter()-t
print(f"import matplotlib: {t1:.2f}s  configdir={matplotlib.get_configdir()}  cachedir={matplotlib.get_cachedir()}")
